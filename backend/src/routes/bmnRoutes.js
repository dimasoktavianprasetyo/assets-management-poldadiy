const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getPool } = require('../config/db');
const { loginHandler, logoutHandler, requireAuth, requireRole, logActivity } = require('../middlewares/bmnAuth');
const crud = require('../controllers/bmnCrudController');
const { executeAndPersistKMeans, computeBookValue } = require('../services/kmeansOrchestrator');

const router = express.Router();

const LOGO_CACHE = {};
function getReportLogoUri(filename) {
  if (LOGO_CACHE[filename] !== undefined) return LOGO_CACHE[filename];
  try {
    const filePath = path.resolve(__dirname, '../../../frontend/public', filename);
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filename).toLowerCase().replace('.', '') || 'png';
    LOGO_CACHE[filename] = `data:image/${ext};base64,${buf.toString('base64')}`;
  } catch {
    LOGO_CACHE[filename] = '';
  }
  return LOGO_CACHE[filename];
}

// Auth Endpoints
router.post('/login', loginHandler);
router.post('/logout', requireAuth, logoutHandler);

// K-Means Analytics Endpoints
router.post('/kmeans/run', requireAuth, requireRole(['pengawas_internal', 'admin_subbagrenmin']), async (req, res) => {
  try {
    const k = Number(req.body?.k || 3);
    const forceRetrain = Boolean(req.body?.retrain);
    const result = await executeAndPersistKMeans(req.user.id_user, k, forceRetrain);
    await logActivity(
      req.user.id_user,
      forceRetrain ? `Pelatihan Ulang Model 10k & Deteksi K-Means (K=${k})` : `Deteksi K-Means Aset Operasional (K=${k})`,
      req
    );
    return res.status(200).json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/kmeans/latest', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const [anaRows] = await pool.query('SELECT * FROM analisis_kmeans ORDER BY id_analisis DESC LIMIT 1');
    if (!anaRows.length) {
      const fresh = await executeAndPersistKMeans(req.user.id_user, 3);
      return res.status(200).json({ success: true, result: fresh });
    }
    const ana = anaRows[0];
    const [centroids] = await pool.query(
      'SELECT klaster_label AS klaster, centroid_frekuensi, centroid_biaya_servis, centroid_durasi_pinjam FROM centroid_klaster WHERE id_analisis = ?',
      [ana.id_analisis]
    );
    const [itemsRaw] = await pool.query(
      `SELECT h.id_hasil AS id, a.kode_bmn, a.nup, a.nama_perangkat, a.nilai_perolehan, a.masa_manfaat_thn, a.tgl_perolehan,
              h.x1_raw, h.x2_raw, h.x3_raw, h.skor_x1_norm AS x1, h.skor_x2_norm AS x2, h.skor_x3_norm AS x3,
              h.jarak_euclidean AS jarak, h.klaster_label AS klaster, h.probabilitas_risiko AS risiko,
              COALESCE(p.total_biaya_rp, 0) AS total_biaya_rp
       FROM hasil_klaster_aset h
       JOIN aset_tik a ON h.id_aset = a.id_aset
       LEFT JOIN (
         SELECT id_aset, SUM(total_biaya) AS total_biaya_rp
         FROM pemeliharaan_aset
         WHERE removed = 0
         GROUP BY id_aset
       ) p ON p.id_aset = a.id_aset
       WHERE h.id_analisis = ?
       ORDER BY h.probabilitas_risiko DESC`,
      [ana.id_analisis]
    );
    const cNormal = centroids.find((c) => c.klaster === 'Normal') || {
      centroid_frekuensi: 0,
      centroid_biaya_servis: 0,
      centroid_durasi_pinjam: 0,
    };
    const items = itemsRaw.map((row) => {
      const { bookValue } = computeBookValue(row.nilai_perolehan, row.masa_manfaat_thn, row.tgl_perolehan);
      const sq1 = (Number(row.x1) - Number(cNormal.centroid_frekuensi)) ** 2;
      const sq2 = (Number(row.x2) - Number(cNormal.centroid_biaya_servis)) ** 2;
      const sq3 = (Number(row.x3) - Number(cNormal.centroid_durasi_pinjam)) ** 2;
      const totSq = sq1 + sq2 + sq3;
      const contrib_x1 = totSq > 0 ? Number(((sq1 / totSq) * 100).toFixed(1)) : 0;
      const contrib_x2 = totSq > 0 ? Number(((sq2 / totSq) * 100).toFixed(1)) : 0;
      const contrib_x3 = totSq > 0 ? Number(Math.max(0, 100 - contrib_x1 - contrib_x2).toFixed(1)) : 0;
      const dominant_feature =
        contrib_x2 >= contrib_x1 && contrib_x2 >= contrib_x3
          ? 'X2'
          : contrib_x1 >= contrib_x3
            ? 'X1'
            : 'X3';
      return {
        id: row.id,
        kode_bmn: row.kode_bmn,
        nama_perangkat: row.nama_perangkat,
        frekuensi_servis: Math.round(Number(row.x1_raw || 0)),
        total_biaya_rp: Math.round(Number(row.total_biaya_rp || 0)),
        nilai_buku_rp: Math.round(bookValue),
        rasio_persen: Number((Number(row.x2_raw || 0) * 100).toFixed(1)),
        durasi_hari: Math.round(Number(row.x3_raw || 0)),
        x1: Number(row.x1),
        x2: Number(row.x2),
        x3: Number(row.x3),
        contrib_x1,
        contrib_x2,
        contrib_x3,
        dominant_feature,
        jarak: Number(row.jarak),
        klaster: row.klaster,
        risiko: row.risiko,
      };
    });
    const parsedMeta = JSON.parse(ana.elbow_json || '[]');
    const elbowArr = Array.isArray(parsedMeta) ? parsedMeta : parsedMeta.elbow || [];
    let trainingCount = !Array.isArray(parsedMeta) && parsedMeta.training_count ? parsedMeta.training_count : 0;
    const trainingDist = !Array.isArray(parsedMeta) && parsedMeta.training_distribution ? parsedMeta.training_distribution : {};
    if (!trainingCount) {
      try {
        const [trCnt] = await pool.query('SELECT COUNT(*) AS c FROM dataset_latih_kmeans');
        trainingCount = Number(trCnt[0]?.c || items.length);
      } catch {
        trainingCount = items.length;
      }
    }

    return res.status(200).json({
      success: true,
      result: {
        id_analisis: ana.id_analisis,
        nilai_k: ana.nilai_k,
        sse_score: Number(ana.sse_score),
        silhouette_score: Number(ana.silhouette_score),
        elbow: elbowArr,
        training_count: trainingCount,
        training_distribution: trainingDist,
        model_path: 'kmeans_model.pkl',
        centroids,
        items,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Analitik & Visualisasi Eksplorasi 10.000 Data Pelatihan Model (Tab 2 K-Means)
router.get('/kmeans/training-analytics', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const [rows] = await pool.query(
      `SELECT kode_sampel, kategori_perangkat, kode_skenario, skenario_pola,
              nilai_perolehan, nilai_buku, frekuensi_servis, total_biaya_servis,
              rasio_biaya_buku, durasi_sirkulasi_hari, status_qc_dominan,
              ketepatan_kembali, label_referensi
       FROM dataset_latih_kmeans`
    );

    if (!rows.length) {
      return res.status(200).json({ success: true, result: { total_count: 0 } });
    }

    let maxX1 = 1;
    let maxX2 = 1;
    let maxX3 = 1;
    for (const r of rows) {
      if (Number(r.frekuensi_servis) > maxX1) maxX1 = Number(r.frekuensi_servis);
      if (Number(r.rasio_biaya_buku) > maxX2) maxX2 = Number(r.rasio_biaya_buku);
      if (Number(r.durasi_sirkulasi_hari) > maxX3) maxX3 = Number(r.durasi_sirkulasi_hari);
    }

    const classCounts = { Normal: 0, Waspada: 0, 'Anomali / Indikasi Fraud': 0 };

    // 1. Histogram X2 (16 bin: 0.0 s/d 3.2, lebar 0.2)
    const histX2 = Array.from({ length: 16 }, (_, i) => ({
      bin: `${(i * 0.2).toFixed(1)}-${((i + 1) * 0.2).toFixed(1)}`,
      mid: Number(((i + 0.5) * 0.2).toFixed(2)),
      Normal: 0,
      Waspada: 0,
      Anomali: 0,
      total: 0,
    }));

    // 2. Histogram X3 (15 bin: 0 s/d 90 hari, lebar 6 hari)
    const histX3 = Array.from({ length: 15 }, (_, i) => ({
      bin: `${i * 6}-${(i + 1) * 6}h`,
      mid: i * 6 + 3,
      Normal: 0,
      Waspada: 0,
      Anomali: 0,
      total: 0,
    }));

    // 3. 2D Heatmap Matrix: X1 (0..4+) x 10 Kolom Rentang Rasio Biaya X2
    const x2Bands = [
      { label: '0%', max: 0.001 },
      { label: '1-15%', max: 0.15 },
      { label: '16-35%', max: 0.35 },
      { label: '36-75%', max: 0.75 },
      { label: '76-115%', max: 1.15 },
      { label: '116-155%', max: 1.55 },
      { label: '156-195%', max: 1.95 },
      { label: '196-235%', max: 2.35 },
      { label: '236-275%', max: 2.75 },
      { label: '>275%', max: Infinity },
    ];
    const x1Rows = ['0x Servis', '1x Servis', '2x Servis', '3x Servis', '4x+ Servis'];
    const heatmapGrid = x1Rows.map((rLabel) => ({
      rowLabel: rLabel,
      cells: x2Bands.map((b) => ({ band: b.label, count: 0, riskSum: 0, avgRisk: 0 })),
    }));

    // 4. Agregasi Skenario untuk Cleveland Dot Plot
    const scenarioMap = new Map();

    // 5. Stratified sample ~650 titik untuk Dense Gradient Scatter Cloud
    const stride = Math.max(1, Math.floor(rows.length / 650));
    const scatterCloud = [];

    rows.forEach((r, idx) => {
      const x1 = Number(r.frekuensi_servis || 0);
      const x2 = Number(r.rasio_biaya_buku || 0);
      const x3 = Number(r.durasi_sirkulasi_hari || 0);
      const n1 = x1 / maxX1;
      const n2 = x2 / maxX2;
      const n3 = x3 / maxX3;
      const risiko = Math.min(99, Math.max(4, Math.round((Math.sqrt(n1 * n1 + n2 * n2 + n3 * n3) / Math.sqrt(3)) * 100)));

      const lbl = r.label_referensi || 'Normal';
      classCounts[lbl] = (classCounts[lbl] || 0) + 1;
      const shortKey = lbl.includes('Anomali') ? 'Anomali' : lbl;

      const b2 = Math.min(15, Math.max(0, Math.floor(x2 / 0.2)));
      histX2[b2][shortKey] += 1;
      histX2[b2].total += 1;

      const b3 = Math.min(14, Math.max(0, Math.floor(x3 / 6)));
      histX3[b3][shortKey] += 1;
      histX3[b3].total += 1;

      const rIdx = Math.min(4, Math.max(0, Math.round(x1)));
      const cIdx = x2Bands.findIndex((b) => x2 <= b.max);
      const cell = heatmapGrid[rIdx].cells[cIdx === -1 ? x2Bands.length - 1 : cIdx];
      cell.count += 1;
      cell.riskSum += risiko;

      const scKey = `${r.kode_skenario}|${r.kategori_perangkat}`;
      if (!scenarioMap.has(scKey)) {
        scenarioMap.set(scKey, {
          key: scKey,
          kode_skenario: r.kode_skenario,
          skenario_pola: r.skenario_pola,
          kategori: r.kategori_perangkat,
          klaster: lbl,
          count: 0,
          sumRisk: 0,
          sumX1: 0,
          sumX2: 0,
          sumX3: 0,
        });
      }
      const scObj = scenarioMap.get(scKey);
      scObj.count += 1;
      scObj.sumRisk += risiko;
      scObj.sumX1 += x1;
      scObj.sumX2 += x2;
      scObj.sumX3 += x3;

      if (idx % stride === 0 && scatterCloud.length < 680) {
        scatterCloud.push({
          kode_sampel: r.kode_sampel,
          skenario: r.kode_skenario,
          klaster: lbl,
          x1,
          x2: Number(x2.toFixed(3)),
          x3,
          x1_norm: Number(n1.toFixed(3)),
          x2_norm: Number(n2.toFixed(3)),
          x3_norm: Number(n3.toFixed(3)),
          risiko,
        });
      }
    });

    heatmapGrid.forEach((row) => {
      row.cells.forEach((c) => {
        c.avgRisk = c.count > 0 ? Math.round(c.riskSum / c.count) : 0;
        delete c.riskSum;
      });
    });

    // Ringkasan 8 skenario utama + breakdown kategori teratas untuk Cleveland Dot Plot
    const byScenarioOnly = new Map();
    for (const v of scenarioMap.values()) {
      if (!byScenarioOnly.has(v.kode_skenario)) {
        byScenarioOnly.set(v.kode_skenario, {
          kode_skenario: v.kode_skenario,
          label: `${v.kode_skenario}: ${v.skenario_pola.replace(/^(Normal|Waspada|Anomali)\s*-\s*/, '')}`,
          klaster: v.klaster,
          count: 0,
          sumRisk: 0,
          sumX1: 0,
          sumX2: 0,
          sumX3: 0,
        });
      }
      const s = byScenarioOnly.get(v.kode_skenario);
      s.count += v.count;
      s.sumRisk += v.sumRisk;
      s.sumX1 += v.sumX1;
      s.sumX2 += v.sumX2;
      s.sumX3 += v.sumX3;
    }

    const clevelandDots = Array.from(byScenarioOnly.values())
      .map((s) => ({
        kode_skenario: s.kode_skenario,
        label: s.label,
        klaster: s.klaster,
        count: s.count,
        avg_risk: Number((s.sumRisk / Math.max(1, s.count)).toFixed(1)),
        avg_x1: Number((s.sumX1 / Math.max(1, s.count)).toFixed(2)),
        avg_x2_pct: Number(((s.sumX2 / Math.max(1, s.count)) * 100).toFixed(1)),
        avg_x3: Number((s.sumX3 / Math.max(1, s.count)).toFixed(1)),
      }))
      .sort((a, b) => a.avg_risk - b.avg_risk);

    const sampleRows = rows.slice(0, 120).map((r, i) => ({
      id: i + 1,
      kode_sampel: r.kode_sampel,
      kategori_perangkat: r.kategori_perangkat,
      kode_skenario: r.kode_skenario,
      skenario_pola: r.skenario_pola,
      nilai_buku: Number(r.nilai_buku),
      frekuensi_servis: Number(r.frekuensi_servis),
      total_biaya_servis: Number(r.total_biaya_servis),
      rasio_biaya_buku: Number(r.rasio_biaya_buku),
      durasi_sirkulasi_hari: Number(r.durasi_sirkulasi_hari),
      status_qc_dominan: r.status_qc_dominan,
      ketepatan_kembali: r.ketepatan_kembali,
      label_referensi: r.label_referensi,
    }));

    return res.status(200).json({
      success: true,
      result: {
        total_count: rows.length,
        class_counts: classCounts,
        scatter_cloud: scatterCloud,
        hist_x2: histX2,
        hist_x3: histX3,
        heatmap: {
          bands: x2Bands.map((b) => b.label),
          rows: heatmapGrid,
        },
        cleveland_dots: clevelandDots,
        sample_rows: sampleRows,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Cek Kesehatan & Risiko Fraud Aset (Real-time warning saat input Mutasi/Sirkulasi)
router.get('/aset/risk-check', requireAuth, async (req, res) => {
  try {
    const kodeBmn = String(req.query.kode_bmn || '').trim();
    if (!kodeBmn) {
      return res.status(400).json({ success: false, message: 'Parameter kode_bmn wajib diisi' });
    }
    const pool = await getPool();
    const [assets] = await pool.query(
      "SELECT id_aset, kode_bmn, nama_perangkat, kondisi, status_operasional FROM aset_tik WHERE kode_bmn = ? AND removed = 0 ORDER BY (status_operasional = 'Tersedia') DESC LIMIT 1",
      [kodeBmn]
    );
    if (!assets.length) {
      return res.status(404).json({ success: false, message: 'Aset tidak ditemukan' });
    }
    const aset = assets[0];

    const [kmeansRows] = await pool.query(
      `SELECT h.klaster_label, h.probabilitas_risiko, h.x1_raw, h.x2_raw, h.x3_raw
       FROM hasil_klaster_aset h
       WHERE h.id_aset = ?
       ORDER BY h.id_analisis DESC LIMIT 1`,
      [aset.id_aset]
    );
    const km = kmeansRows[0] || null;

    const [alertRows] = await pool.query(
      `SELECT tingkat_risiko, indikasi, status_alert
       FROM early_warning_alert
       WHERE id_aset = ? AND status_alert != 'Selesai / Valid'
       ORDER BY id_alert DESC LIMIT 1`,
      [aset.id_aset]
    );
    const alert = alertRows[0] || null;

    const [qcRows] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM pemeliharaan_aset WHERE removed = 0 AND (id_aset = ? OR kode_bmn = ?) AND status_qc = 'Servis Ulang'`,
      [aset.id_aset, kodeBmn]
    );
    const servisUlangCnt = Number(qcRows[0]?.cnt || 0);

    const [lateRows] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM sirkulasi_peminjaman WHERE removed = 0 AND jenis_sirkulasi = 'Peminjaman' AND kode_bmn = ? AND status_pinjam = 'Terlambat'`,
      [kodeBmn]
    );
    const terlambatCnt = Number(lateRows[0]?.cnt || 0);

    const warnings = [];
    let severity = 'success';

    if (aset.status_operasional !== 'Tersedia') {
      warnings.push(`Status operasional saat ini "${aset.status_operasional}" (tidak tersedia untuk mutasi/peminjaman baru).`);
      severity = 'error';
    }
    if (aset.kondisi === 'RB') {
      warnings.push('Kondisi fisik tercatat Rusak Berat (RB) — tidak layak dimutasikan sebelum perbaikan/penghapusan.');
      severity = 'error';
    } else if (aset.kondisi === 'RR') {
      warnings.push('Kondisi fisik tercatat Rusak Ringan (RR) — wajib cek kelayakan sebelum serah terima.');
      if (severity === 'success') severity = 'warning';
    }

    if (km) {
      if (km.klaster_label.includes('Anomali')) {
        warnings.push(
          `Terdeteksi klaster K-Means: ${km.klaster_label} (Skor Risiko ${km.probabilitas_risiko}%, ${Math.round(km.x1_raw)}x servis, rasio biaya ${(Number(km.x2_raw) * 100).toFixed(1)}%, durasi ${Math.round(km.x3_raw)} hr).`
        );
        severity = 'error';
      } else if (km.klaster_label === 'Waspada') {
        warnings.push(
          `Terdeteksi klaster K-Means: Waspada (Skor Risiko ${km.probabilitas_risiko}%). Perlu pengawasan khusus.`
        );
        if (severity === 'success') severity = 'warning';
      }
    }

    if (servisUlangCnt > 0) {
      warnings.push(`Terdapat ${servisUlangCnt} riwayat pemeliharaan dengan status "Servis Ulang" (belum lolos QC).`);
      if (severity === 'success') severity = 'warning';
    }
    if (terlambatCnt > 0) {
      warnings.push(`Terdapat ${terlambatCnt} riwayat sirkulasi dengan status "Terlambat".`);
      if (severity === 'success') severity = 'warning';
    }
    if (alert) {
      warnings.push(`Early Warning (${alert.tingkat_risiko}): ${alert.indikasi} [Status: ${alert.status_alert}]`);
      if (alert.tingkat_risiko === 'Merah') severity = 'error';
      else if (severity === 'success') severity = 'warning';
    }

    return res.status(200).json({
      success: true,
      result: {
        aset,
        kmeans: km,
        alert,
        servis_ulang_count: servisUlangCnt,
        terlambat_count: terlambatCnt,
        severity,
        warnings,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Early Warning & Audit Investigasi
router.get('/alerts', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const [rows] = await pool.query(
      `SELECT e.id_alert AS _id, a.kode_bmn, a.nup, a.nama_perangkat, e.tingkat_risiko, e.indikasi, e.status_alert AS status_audit, e.created_at
       FROM early_warning_alert e
       JOIN aset_tik a ON e.id_aset = a.id_aset
       ORDER BY e.id_alert DESC
       LIMIT 300`
    );
    return res.status(200).json({ success: true, result: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/audit/:alertId', requireAuth, requireRole(['pengawas_internal', 'admin_subbagrenmin']), async (req, res) => {
  try {
    const { alertId } = req.params;
    const { hasil_investigasi, catatan_auditor } = req.body;
    const pool = await getPool();
    await pool.query(
      'INSERT INTO audit_investigasi (id_alert, id_auditor, hasil_investigasi, catatan_auditor) VALUES (?, ?, ?, ?)',
      [alertId, req.user.id_user, hasil_investigasi, catatan_auditor || '']
    );
    await pool.query('UPDATE early_warning_alert SET status_alert = ? WHERE id_alert = ?', [
      hasil_investigasi,
      alertId,
    ]);
    await logActivity(req.user.id_user, `Verifikasi Audit Alert #${alertId}: ${hasil_investigasi}`, req);
    return res.status(200).json({ success: true, message: 'Audit investigasi berhasil disimpan' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Audit Trail Logs
router.get('/logs', requireAuth, async (req, res) => {
  const pool = await getPool();
  const [rows] = await pool.query(
    `SELECT l.id_log AS id, l.created_at, DATE_FORMAT(l.created_at, '%d/%m/%Y %H:%i') AS waktu,
            COALESCE(u.email, 'system') AS user, l.aktivitas AS aksi, l.ip_address AS ip
     FROM log_aktivitas_sistem l LEFT JOIN users u ON l.id_user = u.id_user
     ORDER BY l.id_log DESC LIMIT 100`
  );
  return res.status(200).json({ success: true, result: rows });
});

// Dashboard Eksekutif Live Summary dari MySQL
router.get('/dashboard/summary', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const [assets] = await pool.query('SELECT * FROM aset_tik WHERE removed = 0');
    const [maintRows] = await pool.query('SELECT * FROM pemeliharaan_aset WHERE removed = 0');
    const [anaRows] = await pool.query('SELECT * FROM analisis_kmeans ORDER BY id_analisis DESC LIMIT 1');

    let totalNilaiBuku = 0;
    let totalDepresiasiBulanan = 0;
    let kondisiBaik = 0;
    let kondisiRR = 0;
    let kondisiRB = 0;
    let statusTersedia = 0;
    let statusDipinjam = 0;
    let statusServis = 0;

    for (const a of assets) {
      const { bookValue, annualDep } = computeBookValue(a.nilai_perolehan, a.masa_manfaat_thn, a.tgl_perolehan);
      totalNilaiBuku += bookValue;
      totalDepresiasiBulanan += annualDep / 12;
      if (a.kondisi === 'Baik') kondisiBaik++;
      else if (a.kondisi === 'RR') kondisiRR++;
      else if (a.kondisi === 'RB') kondisiRB++;

      if (a.status_operasional === 'Tersedia') statusTersedia++;
      else if (a.status_operasional === 'Dipinjam') statusDipinjam++;
      else if (a.status_operasional === 'Dalam Servis') statusServis++;
    }

    const totalBiayaServis = maintRows.reduce((s, m) => s + Number(m.total_biaya || 0), 0);
    const activeServisTickets = maintRows.filter((m) => m.status_verifikasi !== 'Selesai').length;
    statusServis = activeServisTickets;

    // Tren Biaya Pemeliharaan vs Depresiasi per Bulan (6 bulan terakhir dari data pemeliharaan)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const monthTotals = {};
    for (const m of maintRows) {
      const dt = m.tgl_lapor ? new Date(m.tgl_lapor) : new Date();
      const label = monthNames[dt.getMonth()];
      monthTotals[label] = (monthTotals[label] || 0) + Number(m.total_biaya || 0);
    }
    const trendData = ['Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov'].map((bulan) => ({
      bulan,
      biaya_servis: Math.round(monthTotals[bulan] || 0),
      depresiasi: Math.round(totalDepresiasiBulanan),
    }));

    let kmeans = {
      nilai_k: 3,
      sse_score: 0,
      silhouette_score: 0,
      elbow: [],
      centroids: [],
      items: [],
    };
    let earlyWarningRows = [];

    if (anaRows.length > 0) {
      const ana = anaRows[0];
      const [centroids] = await pool.query(
        'SELECT klaster_label AS klaster, centroid_frekuensi, centroid_biaya_servis, centroid_durasi_pinjam FROM centroid_klaster WHERE id_analisis = ?',
        [ana.id_analisis]
      );
      const [itemsRaw] = await pool.query(
        `SELECT h.id_hasil AS id, a.id_aset, a.kode_bmn, a.nup, a.nama_perangkat, a.nilai_perolehan, a.masa_manfaat_thn, a.tgl_perolehan,
                h.x1_raw, h.x2_raw, h.x3_raw,
                h.skor_x1_norm AS x1, h.skor_x2_norm AS x2, h.skor_x3_norm AS x3,
                h.jarak_euclidean AS jarak, h.klaster_label AS klaster, h.probabilitas_risiko AS risiko,
                COALESCE((SELECT SUM(p.total_biaya) FROM pemeliharaan_aset p WHERE p.removed = 0 AND (p.id_aset = a.id_aset OR p.kode_bmn = a.kode_bmn)), 0) AS total_biaya_rp
         FROM hasil_klaster_aset h JOIN aset_tik a ON h.id_aset = a.id_aset
         WHERE h.id_analisis = ? ORDER BY h.probabilitas_risiko DESC`,
        [ana.id_analisis]
      );
      const items = itemsRaw.map((row) => {
        const { bookValue } = computeBookValue(row.nilai_perolehan, row.masa_manfaat_thn, row.tgl_perolehan);
        return {
          ...row,
          nilai_perolehan: Math.round(Number(row.nilai_perolehan || 0)),
          nilai_buku_rp: Math.round(bookValue),
          total_biaya_rp: Math.round(Number(row.total_biaya_rp || 0)),
        };
      });
      const parsedDashMeta = JSON.parse(ana.elbow_json || '[]');
      const dashElbow = Array.isArray(parsedDashMeta) ? parsedDashMeta : parsedDashMeta.elbow || [];
      kmeans = {
        nilai_k: ana.nilai_k,
        sse_score: Number(ana.sse_score),
        silhouette_score: Number(ana.silhouette_score),
        elbow: dashElbow,
        centroids,
        items,
      };

      const [alertRows] = await pool.query(
        `SELECT e.id_alert AS \`key\`, a.kode_bmn, a.nup, a.nama_perangkat AS perangkat,
                a.nilai_perolehan, a.masa_manfaat_thn, a.tgl_perolehan,
                h.x1_raw AS frekuensi_x1, h.x3_raw AS durasi_x3, h.jarak_euclidean,
                e.indikasi, e.tingkat_risiko AS level, e.status_alert AS status_audit,
                (SELECT COALESCE(SUM(p.total_biaya), 0) FROM pemeliharaan_aset p WHERE p.id_aset = a.id_aset AND p.removed = 0) AS biaya_servis
         FROM early_warning_alert e
         JOIN aset_tik a ON e.id_aset = a.id_aset
         JOIN hasil_klaster_aset h ON e.id_hasil = h.id_hasil
         WHERE h.id_analisis = ?
         ORDER BY e.id_alert DESC LIMIT 10`,
        [ana.id_analisis]
      );
      earlyWarningRows = alertRows.map((r) => {
        const { bookValue, annualDep } = computeBookValue(r.nilai_perolehan, r.masa_manfaat_thn, r.tgl_perolehan);
        const nb = Math.round(bookValue > 0 ? bookValue : annualDep);
        const rasio = Math.min(100, Math.round((Number(r.biaya_servis) / Math.max(nb, 1)) * 100));
        return {
          key: String(r.key),
          kode_bmn: r.kode_bmn,
          nup: r.nup,
          perangkat: r.perangkat,
          nilai_buku: nb,
          biaya_servis: Number(r.biaya_servis),
          rasio_persen: rasio,
          frekuensi_x1: Number(r.frekuensi_x1),
          durasi_x3: Number(r.durasi_x3),
          jarak_euclidean: Number(r.jarak_euclidean),
          indikasi: r.indikasi,
          level: r.level,
          status_audit: r.status_audit,
        };
      });
    }

    return res.status(200).json({
      success: true,
      result: {
        kpi: {
          total_aset: assets.length,
          kondisi_baik: kondisiBaik,
          dalam_servis: statusServis,
          alert_count: kmeans.items.filter((i) => String(i.klaster || '').toLowerCase().includes('anomali')).length,
          total_nilai_buku: Math.round(totalNilaiBuku),
          total_biaya_servis: Math.round(totalBiayaServis),
          depresiasi_bulanan: Math.round(totalDepresiasiBulanan),
        },
        kondisiData: [
          { name: 'Baik (B)', value: kondisiBaik, color: '#52c41a' },
          { name: 'Rusak Ringan (RR)', value: kondisiRR, color: '#faad14' },
          { name: 'Rusak Berat (RB)', value: kondisiRB, color: '#ff4d4f' },
        ],
        statusCounts: {
          tersedia: statusTersedia,
          dipinjam: statusDipinjam,
          servis: statusServis,
        },
        trendData,
        kmeans,
        earlyWarningRows,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Laporan PDF Resmi (4 Jenis Laporan sesuai PRD berkop BID TIK Polda DIY)
function numberToWordsId(n) {
  const num = Math.floor(Math.abs(Number(n) || 0));
  const satuan = ['', 'Satu', 'Dua', 'Tiga', 'Empat', 'Lima', 'Enam', 'Tujuh', 'Delapan', 'Sembilan', 'Sepuluh', 'Sebelas'];
  if (num < 12) return satuan[num];
  if (num < 20) return `${numberToWordsId(num - 10)} Belas`;
  if (num < 100) return `${satuan[Math.floor(num / 10)]} Puluh${num % 10 ? ` ${satuan[num % 10]}` : ''}`;
  if (num < 200) return `Seratus${num - 100 ? ` ${numberToWordsId(num - 100)}` : ''}`;
  if (num < 1000) return `${satuan[Math.floor(num / 100)]} Ratus${num % 100 ? ` ${numberToWordsId(num % 100)}` : ''}`;
  if (num < 2000) return `Seribu${num - 1000 ? ` ${numberToWordsId(num - 1000)}` : ''}`;
  if (num < 1000000) return `${numberToWordsId(Math.floor(num / 1000))} Ribu${num % 1000 ? ` ${numberToWordsId(num % 1000)}` : ''}`;
  return String(num);
}

router.get('/sirkulasi/dokumen/:id', async (req, res) => {
  try {
    const pool = await getPool();
    const id = Number(req.params.id);
    const [rows] = await pool.query(
      `SELECT s.*, a.nama_perangkat, a.merk_tipe, a.nup, l.kode_ruangan, l.nama_ruangan
       FROM sirkulasi_peminjaman s
       LEFT JOIN aset_tik a ON s.kode_bmn = a.kode_bmn AND a.removed = 0
       LEFT JOIN lokasi_penempatan l ON a.id_lokasi = l.id_lokasi
       WHERE s.id_pinjam = ? AND s.removed = 0
       GROUP BY s.id_pinjam LIMIT 1`,
      [id]
    );
    if (!rows.length) {
      return res.status(404).send('Data sirkulasi tidak ditemukan.');
    }
    const r = rows[0];
    const [personelRows] = await pool.query(
      'SELECT nama_lengkap, pangkat, nrp, jabatan, satker FROM personel WHERE nama_lengkap = ? AND removed = 0 LIMIT 1',
      [r.peminjam_satker || '']
    );
    const p2 = personelRows[0] || {};

    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const isMutasi = r.jenis_sirkulasi === 'Mutasi';
    const isSelesai = r.status_pinjam === 'Selesai';
    const isSpk = !isMutasi && !isSelesai;

    const docTitle = isMutasi
      ? 'BERITA ACARA SERAH TERIMA MUTASI ASET TIK'
      : isSelesai
        ? 'BERITA ACARA SERAH TERIMA PENGEMBALIAN ASET TIK'
        : 'BERITA ACARA SERAH TERIMA PINJAM PAKAI ASET TIK';
    const docShort = isMutasi
      ? 'Berita Acara Serah Terima Mutasi Aset TIK'
      : isSelesai
        ? 'Berita Acara Serah Terima Pengembalian Aset TIK'
        : 'Berita Acara Serah Terima Pinjam Pakai Aset TIK';

    const refDate = isSelesai && r.tgl_kembali_aktual ? new Date(r.tgl_kembali_aktual) : new Date(r.tgl_pinjam || Date.now());
    const hariArr = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const bulanArr = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    const hariStr = hariArr[refDate.getDay()];
    const tglKata = numberToWordsId(refDate.getDate());
    const bulanStr = bulanArr[refDate.getMonth()];
    const tahunKata = numberToWordsId(refDate.getFullYear());
    const tglSprin = r.tgl_pinjam ? new Date(r.tgl_pinjam).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : '-';
    const tglKembaliRencana = r.tgl_kembali_rencana ? new Date(r.tgl_kembali_rencana).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : '-';
    const lokasiStr = r.nama_ruangan ? `${r.kode_ruangan ? `${r.kode_ruangan} - ` : ''}${r.nama_ruangan}` : '-';

    const rawInstansi = req.query.instansi === 'KEPOLISIAN DAERAH D.I. YOGYAKARTA' ? '' : req.query.instansi;
    const kopInstansi = esc(rawInstansi || 'DAERAH ISTIMEWA YOGYAKARTA');
    const kopSatker = esc(req.query.satker || 'BIDANG TEKNOLOGI INFORMASI DAN KOMUNIKASI (BID TIK)');
    const kopAlamat = esc(req.query.alamat || 'Jl. Ringroad Utara, Condongcatur, Depok, Sleman, D.I. Yogyakarta 55283');
    const p1Nama = esc(req.query.nama || 'Subbagrenmin / Pejabat Berwenang');
    const p1Pangkat = esc(req.query.pangkat || '-');
    const p1Nrp = esc(req.query.nrp || '-');
    const p1Jabatan = esc(req.query.jabatan || 'Kepala Bidang TIK Polda D.I. Yogyakarta');

    const p2Nama = esc(p2.nama_lengkap || r.peminjam_satker || '-');
    const p2PangkatNrp = p2.pangkat || p2.nrp ? `${esc(p2.pangkat || '-')}${p2.nrp ? ` / ${esc(p2.nrp)}` : ''}` : '-';
    const p2Jabatan = esc(p2.jabatan || p2.satker || 'Satker / Personel Pengguna');

    const loadLogo = (filename) => {
      try {
        const p = require('path').join(__dirname, '../../../frontend/public', filename);
        const buf = require('fs').readFileSync(p);
        return `data:image/png;base64,${buf.toString('base64')}`;
      } catch {
        return '';
      }
    };
    const logoPolda = loadLogo('Lambang_Polda_DIY.png');
    const logoTik = loadLogo('TIK_POLRI.png');

    const nomorSurat = esc(r.no_bast || r.no_surat_perintah || `-`);
    const html = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8" />
<title>${docTitle} - ${nomorSurat}</title>
<style>
  @page { size: A4 portrait; margin: 16mm 18mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12px; line-height: 1.55; margin: 0; padding: 20px 28px; }
  .kop { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px double #111; padding-bottom: 10px; margin-bottom: 18px; }
  .kop img { width: 58px; height: 58px; object-fit: contain; }
  .kop-text { text-align: center; flex: 1; padding: 0 12px; }
  .kop-text .inst { font-size: 12.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; }
  .kop-text .sat { font-size: 13.5px; font-weight: 700; text-transform: uppercase; margin-top: 1px; }
  .kop-text .alm { font-size: 10.5px; color: #333; margin-top: 3px; }
  .judul { text-align: center; margin: 14px 0 18px; }
  .judul h2 { margin: 0; font-size: 13.5px; text-decoration: underline; letter-spacing: 0.4px; }
  .judul .no { font-size: 12px; margin-top: 3px; }
  table.meta { width: 100%; border-collapse: collapse; margin: 6px 0 10px 18px; }
  table.meta td { padding: 2px 4px; vertical-align: top; }
  table.meta td.lbl { width: 140px; }
  table.meta td.sep { width: 14px; }
  p { text-align: justify; margin: 8px 0; }
  ol.isi { padding-left: 20px; margin: 8px 0; }
  ol.isi li { margin-bottom: 8px; }
  .ttd-grid { display: flex; justify-content: space-between; margin-top: 34px; page-break-inside: avoid; }
  .ttd-col { width: 44%; text-align: center; }
  .ttd-space { height: 64px; }
  .ttd-name { display: inline-block; border-bottom: 1px solid #111; padding-bottom: 4px; margin-bottom: 3px; font-weight: 700; }
  .print-btn { position: fixed; top: 12px; right: 16px; background: #0f766e; color: #fff; border: none; padding: 8px 14px; border-radius: 6px; cursor: pointer; font-weight: 600; }
  @media print { .print-btn { display: none; } body { padding: 0; } }
</style>
</head>
<body>
  <button class="print-btn" onclick="window.print()">Cetak / Unduh PDF</button>
  <div class="kop">
    ${logoPolda ? `<img src="${logoPolda}" alt="Polda DIY" />` : '<div style="width:58px"></div>'}
    <div class="kop-text">
      <div class="inst">KEPOLISIAN NEGARA REPUBLIK INDONESIA</div>
      <div class="inst">${kopInstansi}</div>
      <div class="sat">${kopSatker}</div>
      <div class="alm">${kopAlamat}</div>
    </div>
    ${logoTik ? `<img src="${logoTik}" alt="TIK Polri" />` : '<div style="width:58px"></div>'}
  </div>

  <div class="judul">
    <h2>${docTitle}</h2>
    <div class="no">Nomor : ${nomorSurat}</div>
  </div>

  <p style="text-indent:28px;">
    Pada hari ini <strong>${hariStr}</strong> tanggal <strong>${tglKata}</strong> Bulan <strong>${bulanStr}</strong> Tahun <strong>${tahunKata}</strong> bahwa yang bertandatangan di bawah ini masing-masing :
  </p>

  <table class="meta">
    <tr><td class="lbl">Nama</td><td class="sep">:</td><td><strong>${p1Nama}</strong></td></tr>
    <tr><td class="lbl">Pangkat / NRP</td><td class="sep">:</td><td>${p1Pangkat}${p1Nrp && p1Nrp !== '-' ? ` / ${p1Nrp}` : ''}</td></tr>
    <tr><td class="lbl">Jabatan</td><td class="sep">:</td><td>${p1Jabatan}</td></tr>
  </table>
  <p style="margin-top:2px;">Selanjutnya disebut sebagai <strong>PIHAK KESATU</strong></p>

  <table class="meta">
    <tr><td class="lbl">Nama</td><td class="sep">:</td><td><strong>${p2Nama}</strong></td></tr>
    <tr><td class="lbl">Pangkat / NRP</td><td class="sep">:</td><td>${p2PangkatNrp}</td></tr>
    <tr><td class="lbl">Jabatan / Satker</td><td class="sep">:</td><td>${p2Jabatan}</td></tr>
  </table>
  <p style="margin-top:2px;">Selanjutnya disebut sebagai <strong>PIHAK KEDUA</strong></p>

  <p style="text-indent:28px;">
    ${isSpk
      ? `Berdasarkan Surat Perintah Nomor : <strong>${esc(r.no_surat_perintah || '-')}</strong>, tanggal <strong>${tglSprin}</strong>, tentang Peminjaman Operasional Perangkat TIK pada BID TIK Polda D.I. Yogyakarta, dengan ini <strong>PIHAK KESATU</strong> memberikan izin pinjam pakai perangkat dinas kepada <strong>PIHAK KEDUA</strong> dengan ketentuan sebagai berikut :`
      : `Berdasarkan Surat Perintah Nomor : <strong>${esc(r.no_surat_perintah || '-')}</strong>, tanggal <strong>${tglSprin}</strong>, tentang ${isMutasi ? 'Mutasi Penempatan Perangkat TIK' : 'Pengembalian Perangkat TIK'} pada BID TIK Polda D.I. Yogyakarta, dengan ini telah melaksanakan serah terima perangkat sebagai berikut :`}
  </p>

  <ol class="isi">
    <li>
      ${isSpk
        ? 'Rincian perangkat TIK yang dipinjamkan kepada <strong>PIHAK KEDUA</strong> :'
        : isSelesai
          ? '<strong>PIHAK KEDUA</strong> telah menyerahkan kembali kepada <strong>PIHAK KESATU</strong> :'
          : '<strong>PIHAK KESATU</strong> telah menyerahkan kepada <strong>PIHAK KEDUA</strong> :'}
      <table class="meta" style="margin-left:0;">
        <tr><td class="lbl">Kode BMN</td><td class="sep">:</td><td>${esc(r.kode_bmn || '-')}</td></tr>
        <tr><td class="lbl">Nama Perangkat</td><td class="sep">:</td><td>${esc(r.nama_perangkat || '-')}</td></tr>
        <tr><td class="lbl">Merk / Tipe</td><td class="sep">:</td><td>${esc(r.merk_tipe || '-')}</td></tr>
        <tr><td class="lbl">${isSpk ? 'Kondisi Saat Dipinjam' : 'Kondisi Perangkat'}</td><td class="sep">:</td><td>${esc(isSelesai ? r.kondisi_kembali || r.kondisi_keluar || 'Baik' : r.kondisi_keluar || 'Baik')}</td></tr>
        ${isMutasi ? `<tr><td class="lbl">Lokasi Penempatan</td><td class="sep">:</td><td>${esc(lokasiStr)}</td></tr>` : ''}
        ${isSpk ? `<tr><td class="lbl">Batas Kembali</td><td class="sep">:</td><td><strong>${tglKembaliRencana}</strong></td></tr>` : ''}
        <tr><td class="lbl">${isSpk ? 'Keperluan Dinas' : 'Keterangan'}</td><td class="sep">:</td><td>${esc(r.keperluan_dinas || '-')}</td></tr>
      </table>
    </li>
    ${isSpk
      ? `<li><strong>Kewajiban Pemeliharaan dan Pengamanan:</strong> <strong>PIHAK KEDUA</strong> wajib mempergunakan perangkat semata-mata untuk kepentingan dinas sesuai tugas dan fungsi kesatuan, menjaga keamanan fisik maupun fungsi operasional perangkat, serta dilarang memindahtangankan, meminjamkan kembali kepada pihak lain, membongkar, atau mengubah konfigurasi teknis perangkat tanpa izin tertulis dari <strong>PIHAK KESATU</strong>.</li>
    <li><strong>Batas Waktu dan Konsekuensi Keterlambatan:</strong> <strong>PIHAK KEDUA</strong> wajib mengembalikan perangkat dalam keadaan lengkap beserta seluruh kelengkapan pendukungnya selambat-lambatnya pada tanggal <strong>${tglKembaliRencana}</strong>. Apabila terjadi keterlambatan pengembalian tanpa pemberitahuan atau surat perpanjangan resmi, keterlambatan tersebut akan tercatat secara otomatis pada sistem pengawasan SIM-ASET BID TIK Polda D.I. Yogyakarta sebagai bahan evaluasi dan pengawasan internal.</li>
    <li><strong>Pelaporan Kerusakan atau Kehilangan:</strong> Apabila selama masa peminjaman terjadi gangguan teknis, kerusakan ringan maupun berat, atau kehilangan perangkat, <strong>PIHAK KEDUA</strong> wajib segera melaporkan kepada BID TIK Polda D.I. Yogyakarta untuk dilakukan pemeriksaan fisik, pencatatan tiket pemeliharaan, serta tindak lanjut penyelesaian sesuai ketentuan pengelolaan Barang Milik Negara (BMN) yang berlaku.</li>`
      : `<li>
      <strong>Verifikasi Kondisi dan Kelengkapan:</strong> ${isSelesai
        ? '<strong>PIHAK KESATU</strong> telah melakukan pemeriksaan fisik serta fungsional atas perangkat yang diserahkan kembali oleh <strong>PIHAK KEDUA</strong>, dan menyatakan menerima kembali perangkat tersebut dalam keadaan lengkap sesuai kondisi yang tercantum di atas.'
        : '<strong>PIHAK KEDUA</strong> telah melakukan pemeriksaan fisik serta fungsional atas perangkat yang diserahkan oleh <strong>PIHAK KESATU</strong>, dan menyatakan menerima perangkat tersebut dalam keadaan lengkap dan baik sesuai kondisi yang tercantum di atas.'}
    </li>
    <li>
      <strong>Pencatatan dan Pertanggungjawaban:</strong> Sejak ditandatanganinya ${docShort} ini, tanggung jawab pengamanan, pemeliharaan, pemanfaatan, serta pelaporan kondisi perangkat ${isSelesai ? 'kembali sepenuhnya berada pada pengelolaan inventaris BID TIK Polda D.I. Yogyakarta' : 'beralih sepenuhnya kepada <strong>PIHAK KEDUA</strong> sesuai penempatan yang ditetapkan'}, dan transaksi ini tercatat secara sah pada Sistem Informasi Manajemen Aset (SIM-ASET) BID TIK Polda D.I. Yogyakarta.
    </li>`}
  </ol>

  <p style="text-indent:28px;">
    ${isSpk
      ? `Demikian ${docShort} ini diterbitkan dengan sebenar-benarnya sebagai dasar izin peminjaman dan pengawasan aset dinas di lingkungan Polda D.I. Yogyakarta, untuk dilaksanakan dengan penuh rasa tanggung jawab dan dipergunakan sebagaimana mestinya. Apabila di kemudian hari terdapat perubahan kebutuhan atau ketentuan dinas, akan dilakukan penyesuaian sesuai prosedur yang berlaku.`
      : `Demikian ${docShort} ini dibuat dengan sebenar-benarnya dalam rangkap sebagaimana mestinya dan ditandatangani oleh kedua belah pihak tanpa adanya paksaan dari pihak mana pun, untuk dipergunakan sebagai bukti sah tertib administrasi, akuntabilitas pengelolaan, serta pengawasan Barang Milik Negara (BMN) di lingkungan BID TIK Polda D.I. Yogyakarta.`}
  </p>

  <div class="ttd-grid">
    <div class="ttd-col">
      <div><strong>PIHAK KEDUA</strong></div>
      <div>${p2Jabatan}</div>
      <div class="ttd-space"></div>
      <div><span class="ttd-name">${p2Nama}</span></div>
      ${p2PangkatNrp !== '-' ? `<div style="font-size:11px;">${p2PangkatNrp}</div>` : ''}
    </div>
    <div class="ttd-col">
      <div><strong>PIHAK KESATU</strong></div>
      <div>${p1Jabatan}</div>
      <div class="ttd-space"></div>
      <div><span class="ttd-name">${p1Nama}</span></div>
      ${p1Pangkat !== '-' ? `<div style="font-size:11px;">${p1Pangkat}</div>` : ''}
      ${p1Nrp !== '-' ? `<div style="font-size:11px;">NRP ${p1Nrp}</div>` : ''}
    </div>
  </div>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err) {
    return res.status(500).send(err.message || 'Gagal memuat dokumen');
  }
});

router.get('/pemeliharaan/dokumen/:id', async (req, res) => {
  try {
    const pool = await getPool();
    const id = Number(req.params.id);
    const [rows] = await pool.query(
      `SELECT p.*, a.nama_perangkat, a.merk_tipe, u.nama AS nama_petugas
       FROM pemeliharaan_aset p
       LEFT JOIN aset_tik a ON p.kode_bmn = a.kode_bmn AND a.removed = 0
       LEFT JOIN users u ON p.id_petugas = u.id_user
       WHERE p.id_servis = ? AND p.removed = 0
       GROUP BY p.id_servis LIMIT 1`,
      [id]
    );
    if (!rows.length) {
      return res.status(404).send('Data pemeliharaan tidak ditemukan.');
    }
    const r = rows[0];
    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const isEksternal = Boolean(r.vendor && String(r.vendor).trim() && String(r.vendor).trim() !== '-');
    const isSelesai = r.status_verifikasi === 'Selesai' || r.status_qc === 'Lolos QC';
    const isBastEksternal = isEksternal && isSelesai;
    const docTitle = isBastEksternal
      ? 'BERITA ACARA SERAH TERIMA SELESAI PEMELIHARAAN ASET TIK'
      : isEksternal
        ? 'SURAT PERINTAH KERJA (SPK) PEMELIHARAAN ASET TIK'
        : 'BERITA ACARA PEMERIKSAAN TEKNIS & QUALITY CONTROL (QC)';
    const docShort = isBastEksternal
      ? 'Berita Acara Serah Terima Selesai Pemeliharaan Aset TIK'
      : isEksternal
        ? 'Surat Perintah Kerja (SPK) Pemeliharaan Aset TIK'
        : 'Berita Acara Pemeriksaan Teknis & Quality Control (QC)';

    const refDate = new Date(r.tgl_selesai || r.tgl_lapor || Date.now());
    const hariArr = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const bulanArr = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    const hariStr = hariArr[refDate.getDay()];
    const tglKata = numberToWordsId(refDate.getDate());
    const bulanStr = bulanArr[refDate.getMonth()];
    const tahunKata = numberToWordsId(refDate.getFullYear());
    const laporDate = r.tgl_lapor || r.created_at;
    const tglLaporStr = laporDate ? new Date(laporDate).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : '-';

    const rawInstansi = req.query.instansi === 'KEPOLISIAN DAERAH D.I. YOGYAKARTA' ? '' : req.query.instansi;
    const kopInstansi = esc(rawInstansi || 'DAERAH ISTIMEWA YOGYAKARTA');
    const kopSatker = esc(req.query.satker || 'BIDANG TEKNOLOGI INFORMASI DAN KOMUNIKASI (BID TIK)');
    const kopAlamat = esc(req.query.alamat || 'Jl. Ringroad Utara, Condongcatur, Depok, Sleman, D.I. Yogyakarta 55283');
    const p1Nama = esc(req.query.nama || 'Subbagrenmin / Pejabat Berwenang');
    const p1Pangkat = esc(req.query.pangkat || '-');
    const p1Nrp = esc(req.query.nrp || '-');
    const p1Jabatan = esc(req.query.jabatan || 'Kepala Bidang TIK Polda D.I. Yogyakarta');

    const p2Nama = isEksternal ? esc(r.vendor) : esc(r.nama_petugas || 'Teknisi Subbidtekkom / Subbidtekinfo');
    const p2Jabatan = isEksternal ? 'Vendor Pelaksana Pemeliharaan' : 'Operator / Teknisi Internal BID TIK';

    const loadLogo = (filename) => {
      try {
        const p = require('path').join(__dirname, '../../../frontend/public', filename);
        const buf = require('fs').readFileSync(p);
        return `data:image/png;base64,${buf.toString('base64')}`;
      } catch {
        return '';
      }
    };
    const logoPolda = loadLogo('Lambang_Polda_DIY.png');
    const logoTik = loadLogo('TIK_POLRI.png');
    const nomorSurat = esc(
      isBastEksternal
        ? `BAST/${r.no_tiket || r.no_spk || '-'}`
        : isEksternal
          ? r.no_spk || r.no_tiket || '-'
          : r.no_tiket || '-'
    );
    const biayaFmt = `Rp ${Number(r.total_biaya || 0).toLocaleString('id-ID')}`;

    const html = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8" />
<title>${docTitle} - ${nomorSurat}</title>
<style>
  @page { size: A4 portrait; margin: 16mm 18mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12px; line-height: 1.55; margin: 0; padding: 20px 28px; }
  .kop { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px double #111; padding-bottom: 10px; margin-bottom: 18px; }
  .kop img { width: 58px; height: 58px; object-fit: contain; }
  .kop-text { text-align: center; flex: 1; padding: 0 12px; }
  .kop-text .inst { font-size: 12.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; }
  .kop-text .sat { font-size: 13.5px; font-weight: 700; text-transform: uppercase; margin-top: 1px; }
  .kop-text .alm { font-size: 10.5px; color: #333; margin-top: 3px; }
  .judul { text-align: center; margin: 14px 0 18px; }
  .judul h2 { margin: 0; font-size: 13.5px; text-decoration: underline; letter-spacing: 0.4px; }
  .judul .no { font-size: 12px; margin-top: 3px; }
  table.meta { width: 100%; border-collapse: collapse; margin: 6px 0 10px 18px; }
  table.meta td { padding: 2px 4px; vertical-align: top; }
  table.meta td.lbl { width: 160px; }
  table.meta td.sep { width: 14px; }
  p { text-align: justify; margin: 8px 0; }
  ol.isi { padding-left: 20px; margin: 8px 0; }
  ol.isi li { margin-bottom: 8px; }
  .ttd-grid { display: flex; justify-content: space-between; margin-top: 34px; page-break-inside: avoid; }
  .ttd-col { width: 44%; text-align: center; }
  .ttd-space { height: 64px; }
  .ttd-name { display: inline-block; border-bottom: 1px solid #111; padding-bottom: 4px; margin-bottom: 3px; font-weight: 700; }
  .print-btn { position: fixed; top: 12px; right: 16px; background: #0f766e; color: #fff; border: none; padding: 8px 14px; border-radius: 6px; cursor: pointer; font-weight: 600; }
  @media print { .print-btn { display: none; } body { padding: 0; } }
</style>
</head>
<body>
  <button class="print-btn" onclick="window.print()">Cetak / Unduh PDF</button>
  <div class="kop">
    ${logoPolda ? `<img src="${logoPolda}" alt="Polda DIY" />` : '<div style="width:58px"></div>'}
    <div class="kop-text">
      <div class="inst">KEPOLISIAN NEGARA REPUBLIK INDONESIA</div>
      <div class="inst">${kopInstansi}</div>
      <div class="sat">${kopSatker}</div>
      <div class="alm">${kopAlamat}</div>
    </div>
    ${logoTik ? `<img src="${logoTik}" alt="TIK Polri" />` : '<div style="width:58px"></div>'}
  </div>

  <div class="judul">
    <h2>${docTitle}</h2>
    <div class="no">Nomor : ${nomorSurat}</div>
  </div>

  <p style="text-indent:28px;">
    Pada hari ini <strong>${hariStr}</strong> tanggal <strong>${tglKata}</strong> Bulan <strong>${bulanStr}</strong> Tahun <strong>${tahunKata}</strong>, yang bertanda tangan di bawah ini masing-masing :
  </p>

  <table class="meta">
    <tr><td class="lbl">Nama</td><td class="sep">:</td><td><strong>${p1Nama}</strong></td></tr>
    <tr><td class="lbl">Pangkat / NRP</td><td class="sep">:</td><td>${p1Pangkat}${p1Nrp && p1Nrp !== '-' ? ` / ${p1Nrp}` : ''}</td></tr>
    <tr><td class="lbl">Jabatan</td><td class="sep">:</td><td>${p1Jabatan}</td></tr>
  </table>
  <p style="margin-top:2px;">Selanjutnya disebut sebagai <strong>PIHAK KESATU</strong></p>

  <table class="meta">
    <tr><td class="lbl">Nama / Pihak</td><td class="sep">:</td><td><strong>${p2Nama}</strong></td></tr>
    <tr><td class="lbl">Peran / Jabatan</td><td class="sep">:</td><td>${p2Jabatan}</td></tr>
  </table>
  <p style="margin-top:2px;">Selanjutnya disebut sebagai <strong>PIHAK KEDUA</strong></p>

  <p style="text-indent:28px;">
    ${isBastEksternal
      ? `Berdasarkan Surat Perintah Kerja (SPK) Nomor : <strong>${esc(r.no_spk || '-')}</strong> dan Tiket Kerusakan Nomor : <strong>${esc(r.no_tiket || '-')}</strong> tanggal <strong>${tglLaporStr}</strong>, dengan ini telah melaksanakan serah terima hasil pekerjaan pemeliharaan perangkat TIK yang telah selesai dan dinyatakan <strong>${esc(r.status_qc || 'Lolos QC')}</strong> sebagai berikut :`
      : isEksternal
        ? `Berdasarkan Tiket Kerusakan Nomor : <strong>${esc(r.no_tiket || '-')}</strong> tanggal <strong>${tglLaporStr}</strong>, dengan ini <strong>PIHAK KESATU</strong> memerintahkan kepada <strong>PIHAK KEDUA</strong> untuk melaksanakan pekerjaan pemeliharaan/perbaikan perangkat TIK dengan rincian dan ketentuan sebagai berikut :`
        : `Berdasarkan Tiket Kerusakan Nomor : <strong>${esc(r.no_tiket || '-')}</strong> tanggal <strong>${tglLaporStr}</strong>, telah dilaksanakan pemeriksaan teknis, perbaikan ringan mandiri, serta uji kelayakan teknis (<em>Quality Control</em> / QC) pada perangkat TIK dengan rincian sebagai berikut :`}
  </p>

  <ol class="isi">
    <li>
      <strong>Rincian Perangkat dan Pekerjaan :</strong>
      <table class="meta" style="margin-left:0;">
        <tr><td class="lbl">No. Tiket Servis</td><td class="sep">:</td><td>${esc(r.no_tiket || '-')}</td></tr>
        <tr><td class="lbl">Kode BMN</td><td class="sep">:</td><td>${esc(r.kode_bmn || '-')}</td></tr>
        <tr><td class="lbl">Nama Perangkat</td><td class="sep">:</td><td>${esc(r.nama_perangkat || '-')}</td></tr>
        <tr><td class="lbl">Merk / Tipe</td><td class="sep">:</td><td>${esc(r.merk_tipe || '-')}</td></tr>
        <tr><td class="lbl">Diagnosis Kerusakan</td><td class="sep">:</td><td>${esc(r.jenis_kerusakan || '-')}</td></tr>
        <tr><td class="lbl">Hasil Uji QC</td><td class="sep">:</td><td><strong>${esc(r.status_qc || '-')}</strong></td></tr>
        <tr><td class="lbl">Status Verifikasi</td><td class="sep">:</td><td>${esc(r.status_verifikasi || '-')}</td></tr>
        ${isEksternal ? `<tr><td class="lbl">Total Biaya Servis</td><td class="sep">:</td><td><strong>${biayaFmt}</strong></td></tr>` : ''}
      </table>
    </li>
    ${isBastEksternal
      ? `<li><strong>Serah Terima Hasil Pekerjaan:</strong> <strong>PIHAK KEDUA</strong> telah menyerahkan kembali perangkat TIK yang telah selesai diperbaiki beserta seluruh kelengkapannya kepada <strong>PIHAK KESATU</strong>, dan <strong>PIHAK KESATU</strong> telah memeriksa serta menerima hasil pekerjaan tersebut dalam keadaan lengkap, baik, dan berfungsi normal sesuai spesifikasi teknis.</li>
    <li><strong>Verifikasi Uji Kelayakan Teknis (QC) dan Realisasi Biaya:</strong> Berdasarkan hasil Uji Kelayakan Teknis (QC) oleh tim teknis BID TIK Polda D.I. Yogyakarta, perangkat dinyatakan <strong>${esc(r.status_qc || 'Lolos QC')}</strong> dan siap dipergunakan kembali untuk kepentingan dinas. Nilai realisasi biaya faktur sebesar <strong>${biayaFmt}</strong> tercatat secara sah sebagai bukti pertanggungjawaban administrasi pemeliharaan BMN pada sistem SIM-ASET BID TIK Polda D.I. Yogyakarta.</li>`
      : isEksternal
        ? `<li><strong>Lingkup Pekerjaan dan Standar Mutu:</strong> <strong>PIHAK KEDUA</strong> wajib melaksanakan perbaikan serta penggantian suku cadang sesuai diagnosis teknis dengan menggunakan komponen yang layak pakai, standar mutu yang baik, serta menjaga keamanan dan kerahasiaan perangkat maupun data dinas.</li>
    <li><strong>Uji Kelayakan Teknis (QC) dan Realisasi Biaya:</strong> Penyelesaian pekerjaan dinyatakan sah apabila perangkat telah lolos Uji Kelayakan Teknis (QC) oleh tim teknis BID TIK Polda D.I. Yogyakarta. Pembayaran realisasi biaya faktur sebesar <strong>${biayaFmt}</strong> dilaksanakan sesuai ketentuan administrasi keuangan dan pengelolaan BMN yang berlaku.</li>`
        : `<li><strong>Pelaksanaan Perbaikan Mandiri:</strong> <strong>PIHAK KEDUA</strong> telah melakukan diagnosis kerusakan dan tindakan perbaikan ringan secara mandiri tanpa melibatkan vendor eksternal maupun penerbitan SPK vendor.</li>
    <li><strong>Pernyataan Uji Kelayakan Teknis (QC):</strong> Berdasarkan hasil pemeriksaan fisik dan fungsional, perangkat dinyatakan berstatus <strong>${esc(r.status_qc || '-')}</strong> dan dicatat secara sah pada Sistem Informasi Manajemen Aset (SIM-ASET) BID TIK Polda D.I. Yogyakarta sebagai bahan pengawasan dan evaluasi pemeliharaan aset.</li>`}
  </ol>

  <p style="text-indent:28px;">
    Demikian ${docShort} ini dibuat dengan sebenar-benarnya dalam rangkap sebagaimana mestinya untuk dilaksanakan dengan penuh rasa tanggung jawab serta dipergunakan sebagai bukti sah tertib administrasi pemeliharaan Barang Milik Negara (BMN) di lingkungan BID TIK Polda D.I. Yogyakarta.
  </p>

  <div class="ttd-grid">
    <div class="ttd-col">
      <div><strong>PIHAK KEDUA</strong></div>
      <div>${p2Jabatan}</div>
      <div class="ttd-space"></div>
      <div><span class="ttd-name">${p2Nama}</span></div>
    </div>
    <div class="ttd-col">
      <div><strong>PIHAK KESATU</strong></div>
      <div>${p1Jabatan}</div>
      <div class="ttd-space"></div>
      <div><span class="ttd-name">${p1Nama}</span></div>
      ${p1Pangkat !== '-' ? `<div style="font-size:11px;">${p1Pangkat}</div>` : ''}
      ${p1Nrp !== '-' ? `<div style="font-size:11px;">NRP ${p1Nrp}</div>` : ''}
    </div>
  </div>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err) {
    return res.status(500).send(err.message || 'Gagal memuat dokumen pemeliharaan');
  }
});

router.get('/laporan/pdf/:jenis', async (req, res) => {
  try {
    const pool = await getPool();
    const { jenis } = req.params;
    let thead = '';
    let tbody = '';
    let customBodyHtml = '';
    let judul = jenis.replace(/-/g, ' ');

    if (jenis === 'sirkulasi-mutasi') {
      judul = 'Laporan Sirkulasi Peminjaman & Mutasi BMN';
      const [rows] = await pool.query(
        `SELECT s.*, l.nama_ruangan AS lokasi_tujuan_nama, l.kode_ruangan AS lokasi_tujuan_kode
         FROM sirkulasi_peminjaman s
         LEFT JOIN aset_tik a ON s.kode_bmn = a.kode_bmn AND a.removed = 0
         LEFT JOIN lokasi_penempatan l ON a.id_lokasi = l.id_lokasi
         WHERE s.removed = 0
         GROUP BY s.id_pinjam
         ORDER BY s.id_pinjam DESC`
      );
      const [personelRows] = await pool.query('SELECT nama_lengkap, satker FROM personel WHERE removed = 0');
      const personelSatkerMap = Object.fromEntries(
        personelRows.map((p) => [String(p.nama_lengkap || '').trim().toLowerCase(), p.satker])
      );
      const formatPeminjam = (nama) => {
        if (!nama) return '-';
        const satker = personelSatkerMap[String(nama).trim().toLowerCase()];
        return satker ? `${nama}<br/><small style="color:#555;">Satker: ${satker}</small>` : nama;
      };

      const pinjamRows = rows.filter((r) => r.jenis_sirkulasi !== 'Mutasi');
      const mutasiRows = rows.filter((r) => r.jenis_sirkulasi === 'Mutasi');

      const formatKetPinjam = (r) => {
        if (!r.tgl_kembali_rencana) return '-';
        const rencana = new Date(r.tgl_kembali_rencana);
        rencana.setHours(0, 0, 0, 0);
        if (r.tgl_kembali_aktual) {
          const aktual = new Date(r.tgl_kembali_aktual);
          aktual.setHours(0, 0, 0, 0);
          const diff = Math.round((aktual - rencana) / 86400000);
          if (diff < 0) return `Lebih cepat ${Math.abs(diff)} hari`;
          if (diff === 0) return 'Tepat waktu';
          return `Terlambat ${diff} hari`;
        }
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const overdue = Math.round((today - rencana) / 86400000);
        return overdue > 0 ? `Terlambat ${overdue} hari (belum kembali)` : 'Dalam masa pinjam';
      };

      const pinjamHtml = pinjamRows.length
        ? pinjamRows
            .map(
              (r, i) =>
                `<tr><td>${i + 1}</td><td>${r.no_bast}</td><td>${r.no_surat_perintah}</td><td>${r.kode_bmn || '-'}</td><td>${formatPeminjam(r.peminjam_satker)}</td><td class="nowrap">${new Date(r.tgl_pinjam).toLocaleDateString('id-ID')}</td><td class="nowrap">${r.tgl_kembali_rencana ? new Date(r.tgl_kembali_rencana).toLocaleDateString('id-ID') : '-'}</td><td class="nowrap">${r.tgl_kembali_aktual ? new Date(r.tgl_kembali_aktual).toLocaleDateString('id-ID') : '-'}</td><td>${r.status_pinjam}</td><td>${formatKetPinjam(r)}</td></tr>`
            )
            .join('')
        : '<tr><td colspan="10" style="text-align:center;">Tidak ada data peminjaman</td></tr>';

      const mutasiHtml = mutasiRows.length
        ? mutasiRows
            .map((r, i) => {
              const statusMutasi =
                r.status_pinjam === 'Menunggu Verifikasi' || r.status_pinjam === 'Ditolak'
                  ? r.status_pinjam
                  : 'Selesai Mutasi';
              const ruang = r.lokasi_tujuan_nama
                ? `${r.lokasi_tujuan_kode ? `${r.lokasi_tujuan_kode} - ` : ''}${r.lokasi_tujuan_nama}`
                : '-';
              return `<tr><td>${i + 1}</td><td>${r.no_bast}</td><td>${r.no_surat_perintah}</td><td>${r.kode_bmn || '-'}</td><td>${formatPeminjam(r.peminjam_satker)}</td><td>${ruang}</td><td class="nowrap">${new Date(r.tgl_pinjam).toLocaleDateString('id-ID')}</td><td>${statusMutasi}</td></tr>`;
            })
            .join('')
        : '<tr><td colspan="8" style="text-align:center;">Tidak ada data mutasi</td></tr>';

      customBodyHtml = `
        <h4>1. Daftar Peminjaman Operasional Aset TIK</h4>
        <p style="font-size:11px;color:#444;margin:4px 0 8px;"><em>Peminjaman adalah penggunaan sementara perangkat TIK oleh Satker/Personel berdasarkan Surat Perintah dengan batas waktu pengembalian.</em></p>
        <table><thead><tr><th>No</th><th>No. BAST</th><th>No. Sprin</th><th>Kode BMN</th><th>Peminjam / Satker</th><th>Tgl Pinjam</th><th>Rencana Kembali</th><th>Kembali Aktual</th><th>Status</th><th>Keterangan</th></tr></thead><tbody>${pinjamHtml}</tbody></table>
        <h4 style="margin-top:18px;">2. Daftar Mutasi Penempatan Aset TIK</h4>
        <p style="font-size:11px;color:#444;margin:4px 0 8px;"><em>Mutasi adalah pemindahan hak penguasaan dan/atau lokasi penempatan perangkat TIK antar Satker atau ruangan secara permanen.</em></p>
        <table><thead><tr><th>No</th><th>No. BAST</th><th>No. Sprin</th><th>Kode BMN</th><th>Penerima / Satker</th><th>Ruangan Tujuan</th><th>Tgl Mutasi</th><th>Status</th></tr></thead><tbody>${mutasiHtml}</tbody></table>`;
    } else if (jenis === 'pemeliharaan-qc') {
      judul = 'Laporan Pemeliharaan Perangkat TIK';
      const [rows] = await pool.query('SELECT * FROM pemeliharaan_aset WHERE removed = 0 ORDER BY id_servis DESC');
      const isEksternal = (r) => r.vendor && String(r.vendor).trim() && String(r.vendor).trim() !== '-';
      const internalRows = rows.filter((r) => !isEksternal(r));
      const eksternalRows = rows.filter((r) => isEksternal(r));

      const internalHtml = internalRows.length
        ? internalRows
            .map(
              (r, i) =>
                `<tr><td>${i + 1}</td><td>${r.no_tiket}</td><td>${r.kode_bmn || '-'}</td><td>${r.jenis_kerusakan}</td><td>${r.status_qc}</td><td>${r.status_verifikasi || '-'}</td></tr>`
            )
            .join('')
        : '<tr><td colspan="6" style="text-align:center;">Tidak ada data pemeliharaan internal</td></tr>';

      let sumBiaya = 0;
      const eksternalHtml = eksternalRows.length
        ? eksternalRows
            .map((r, i) => {
              const biaya = Number(r.total_biaya || 0);
              sumBiaya += biaya;
              const noBast =
                r.status_qc === 'Lolos QC' || r.status_verifikasi === 'Selesai'
                  ? `BAST/${r.no_tiket || r.no_spk || '-'}`
                  : '-';
              return `<tr><td>${i + 1}</td><td>${r.no_tiket}</td><td>${r.kode_bmn || '-'}</td><td>${r.jenis_kerusakan}</td><td class="nowrap">${r.no_spk || '-'}</td><td class="nowrap">${noBast}</td><td>${r.vendor || '-'}</td><td>${r.status_qc}</td><td class="nowrap">Rp ${biaya.toLocaleString('id-ID')}</td></tr>`;
            })
            .join('') +
          `<tr style="font-weight:bold;background:#f5f5f5;"><td colspan="8" style="text-align:right;">TOTAL BIAYA VENDOR (${eksternalRows.length} Tiket)</td><td class="nowrap">Rp ${sumBiaya.toLocaleString('id-ID')}</td></tr>`
        : '<tr><td colspan="9" style="text-align:center;">Tidak ada data pemeliharaan eksternal vendor</td></tr>';

      customBodyHtml = `
        <h4>1. Pemeliharaan Internal (Mandiri)</h4>
        <p style="font-size:11px;color:#444;margin:4px 0 8px;"><em>Pemeliharaan internal adalah perbaikan ringan mandiri yang ditangani langsung oleh Operator/Teknisi (Subbidtekkom &amp; Subbidtekinfo) beserta uji kelayakan teknis (QC).</em></p>
        <table><thead><tr><th>No</th><th>No. Tiket</th><th>Kode BMN</th><th>Diagnosis Kerusakan</th><th>Status QC</th><th>Status Verifikasi</th></tr></thead><tbody>${internalHtml}</tbody></table>
        <h4 style="margin-top:18px;">2. Pemeliharaan Eksternal (Vendor Rekanan &amp; SPK)</h4>
        <p style="font-size:11px;color:#444;margin:4px 0 8px;"><em>Pemeliharaan eksternal adalah perbaikan berat atau pengadaan suku cadang yang dilaksanakan oleh Vendor Rekanan berdasarkan Surat Perintah Kerja (SPK) dan realisasi biaya faktur.</em></p>
        <table><thead><tr><th>No</th><th>No. Tiket</th><th>Kode BMN</th><th>Diagnosis Kerusakan</th><th>No. SPK</th><th>No. BAST</th><th>Vendor</th><th>Status QC</th><th>Total Biaya</th></tr></thead><tbody>${eksternalHtml}</tbody></table>`;
    } else if (jenis === 'audit-kmeans') {
      judul = 'Laporan Audit K-Means Clustering & Early Warning Fraud';
      const [rows] = await pool.query(
        `SELECT a.kode_bmn, a.nama_perangkat, h.x1_raw, h.x2_raw, h.x3_raw,
                h.skor_x1_norm, h.skor_x2_norm, h.skor_x3_norm, h.jarak_euclidean, h.klaster_label, h.probabilitas_risiko
         FROM hasil_klaster_aset h JOIN aset_tik a ON h.id_aset = a.id_aset
         WHERE h.id_analisis = (SELECT MAX(id_analisis) FROM analisis_kmeans) ORDER BY h.probabilitas_risiko DESC`
      );
      const cntAnomali = rows.filter((r) => String(r.klaster_label || '').toLowerCase().includes('anomali') || String(r.klaster_label || '').toLowerCase().includes('fraud')).length;
      const cntWaspada = rows.filter((r) => String(r.klaster_label || '').toLowerCase().includes('waspada')).length;
      const cntNormal = Math.max(0, rows.length - cntAnomali - cntWaspada);
      const rowsHtml = rows
        .map((r, i) => {
          const lbl = String(r.klaster_label || '').toLowerCase();
          const tindak =
            lbl.includes('anomali') || lbl.includes('fraud')
              ? 'Perlu Audit Lanjutan'
              : lbl.includes('waspada')
                ? 'Pemantauan'
                : 'Aman';
          return `<tr>
            <td>${i + 1}</td>
            <td class="nowrap">${r.kode_bmn}</td>
            <td>${r.nama_perangkat}</td>
            <td class="nowrap">${Number(r.skor_x1_norm).toFixed(2)}<br/><small style="color:#555;">${Math.round(Number(r.x1_raw || 0))}x servis</small></td>
            <td class="nowrap">${Number(r.skor_x2_norm).toFixed(2)}<br/><small style="color:#555;">rasio ${Number(r.x2_raw || 0).toFixed(2)}</small></td>
            <td class="nowrap">${Number(r.skor_x3_norm).toFixed(2)}<br/><small style="color:#555;">${Math.round(Number(r.x3_raw || 0))} hr</small></td>
            <td class="nowrap">${Number(r.jarak_euclidean).toFixed(3)}</td>
            <td>${r.klaster_label}</td>
            <td class="nowrap">${r.probabilitas_risiko}%</td>
            <td>${tindak}</td>
          </tr>`;
        })
        .join('');
      customBodyHtml = `
        <div style="border:1px solid #cbd5e1;background:#f8fafc;border-radius:6px;padding:8px 12px;margin:8px 0 12px;font-size:11.5px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <span><strong>Total Aset Dianalisis:</strong> ${rows.length} Unit</span>
          <span><strong>Normal:</strong> ${cntNormal}</span>
          <span><strong>Waspada:</strong> ${cntWaspada}</span>
          <span><strong>Anomali / Indikasi Fraud:</strong> ${cntAnomali}</span>
        </div>
        <table><thead><tr><th>No</th><th>Kode BMN</th><th>Perangkat TIK</th><th>X1 (Frek.)</th><th>X2 (Rasio)</th><th>X3 (Durasi)</th><th>Jarak</th><th>Klaster</th><th>Risiko</th><th>Tindak Lanjut</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
    } else if (jenis === 'rekonsiliasi-bar') {
      judul = 'Berita Acara Rekonsiliasi (BAR) & Stock Opname BMN';
      const [rows] = await pool.query(
        `SELECT r.*, (SELECT COUNT(*) FROM detail_rekonsiliasi d WHERE d.id_rekon = r.id_rekon) AS jml_detail
         FROM rekonsiliasi_bmn r WHERE r.removed = 0 ORDER BY r.id_rekon DESC`
      );
      const [detRows] = await pool.query(
        `SELECT d.*, a.kode_bmn, a.nup, a.nama_perangkat, a.kondisi AS kondisi_sistem, a.id_lokasi AS id_lokasi_sistem,
                l.kode_ruangan AS kode_ruangan_faktual, l.nama_ruangan AS nama_ruangan_faktual
         FROM detail_rekonsiliasi d
         JOIN aset_tik a ON d.id_aset = a.id_aset
         LEFT JOIN lokasi_penempatan l ON d.id_lokasi_faktual = l.id_lokasi
         ORDER BY d.id_rekon DESC, d.id_detail_rekon ASC`
      );
      const detByRekon = {};
      detRows.forEach((d) => {
        if (!detByRekon[d.id_rekon]) detByRekon[d.id_rekon] = [];
        detByRekon[d.id_rekon].push(d);
      });

      const rekapHtml = rows
        .map(
          (r, i) =>
            `<tr><td>${i + 1}</td><td class="nowrap">${r.no_bar}</td><td>${r.periode}</td><td>${r.tahun}</td><td>${r.satker}</td><td>${r.status_rekon}</td><td class="nowrap">${r.jml_detail || 0} unit</td><td>${r.catatan || '-'}</td></tr>`
        )
        .join('');

      const detailSections = rows
        .map((r) => {
          const items = detByRekon[r.id_rekon] || [];
          const itemsHtml = items.length
            ? items
                .map((d, idx) => {
                  const kondisiOk = !d.kondisi_faktual || d.kondisi_faktual === d.kondisi_sistem;
                  const lokasiOk = !d.id_lokasi_faktual || Number(d.id_lokasi_faktual) === Number(d.id_lokasi_sistem);
                  const statusItem = kondisiOk && lokasiOk ? 'Sesuai' : 'Selisih';
                  const lokStr = d.nama_ruangan_faktual
                    ? `${d.kode_ruangan_faktual ? `${d.kode_ruangan_faktual} - ` : ''}${d.nama_ruangan_faktual}`
                    : '-';
                  return `<tr><td>${idx + 1}</td><td class="nowrap">${d.kode_bmn}</td><td>${d.nup || '-'}</td><td>${d.nama_perangkat}</td><td>${d.kondisi_sistem || '-'}</td><td>${d.kondisi_faktual || '-'}</td><td>${lokStr}</td><td>${statusItem}</td><td>${d.keterangan || '-'}</td></tr>`;
                })
                .join('')
            : '<tr><td colspan="9" style="text-align:center;">Belum ada rincian unit pada BAR ini</td></tr>';
          return `<h4 style="margin-top:16px;">Rincian Unit — ${r.no_bar} (${r.satker} · ${items.length} Unit)</h4>
            <table><thead><tr><th>No</th><th>Kode BMN</th><th>NUP</th><th>Nama Perangkat</th><th>Kondisi Sistem</th><th>Kondisi Faktual</th><th>Lokasi Faktual</th><th>Status</th><th>Keterangan</th></tr></thead><tbody>${itemsHtml}</tbody></table>`;
        })
        .join('');

      customBodyHtml = `
        <h4>1. Ringkasan Berita Acara Rekonsiliasi (BAR) — (${rows.length} Dokumen)</h4>
        <table><thead><tr><th>No</th><th>No. BAR</th><th>Periode</th><th>Tahun</th><th>Satuan Kerja</th><th>Hasil Rekonsiliasi</th><th>Detail Unit</th><th>Catatan</th></tr></thead><tbody>${rekapHtml}</tbody></table>
        <h4 style="margin-top:18px;">2. Lampiran Rincian Unit Hasil Stock Opname</h4>
        ${detailSections}`;
    } else if (jenis === 'data-master') {
      judul = 'Laporan Data Induk Pengelolaan BMN';
      const [satkerRows] = await pool.query('SELECT kode_satker, nama_satker, pimpinan_satker, telepon FROM satuan_kerja WHERE removed = 0 ORDER BY id_satker ASC');
      const [personelRows] = await pool.query('SELECT nrp, nama_lengkap, pangkat, jabatan, satker FROM personel WHERE removed = 0 ORDER BY id_personel ASC');
      const [kategoriRows] = await pool.query('SELECT kode_kategori, nama_kategori, masa_manfaat_default FROM kategori_aset WHERE removed = 0 ORDER BY id_kategori ASC');
      const [vendorRows] = await pool.query('SELECT nama_vendor, npwp, telepon, alamat, status_vendor FROM vendor_pelaksana WHERE removed = 0 ORDER BY id_vendor ASC');
      const [lokasiRows] = await pool.query('SELECT kode_ruangan, nama_ruangan FROM lokasi_penempatan WHERE removed = 0 ORDER BY id_lokasi ASC');

      const satkerHtml = satkerRows.map((r, i) => `<tr><td>${i + 1}</td><td>${r.kode_satker}</td><td>${r.nama_satker}</td><td>${r.pimpinan_satker || '-'}</td><td>${r.telepon || '-'}</td></tr>`).join('');
      const personelHtml = personelRows.map((r, i) => `<tr><td>${i + 1}</td><td>${r.nrp}</td><td>${r.nama_lengkap}</td><td>${r.pangkat || '-'}</td><td>${r.jabatan || '-'}</td><td>${r.satker || '-'}</td></tr>`).join('');
      const kategoriHtml = kategoriRows.map((r, i) => `<tr><td>${i + 1}</td><td>${r.kode_kategori}</td><td>${r.nama_kategori}</td><td>${r.masa_manfaat_default} Tahun</td></tr>`).join('');
      const vendorHtml = vendorRows.map((r, i) => `<tr><td>${i + 1}</td><td>${r.nama_vendor}</td><td class="nowrap">${r.npwp || '-'}</td><td class="nowrap">${r.telepon || '-'}</td><td>${r.alamat || '-'}</td><td>${r.status_vendor}</td></tr>`).join('');
      const lokasiHtml = lokasiRows.length
        ? lokasiRows.map((r, i) => `<tr><td>${i + 1}</td><td class="nowrap">${r.kode_ruangan || '-'}</td><td>${r.nama_ruangan || '-'}</td></tr>`).join('')
        : '<tr><td colspan="3" style="text-align:center;">Tidak ada data lokasi penempatan</td></tr>';

      customBodyHtml = `
        <h4>1. Daftar Satuan Kerja (Satker) — (${satkerRows.length} Data)</h4>
        <table><thead><tr><th>No</th><th>Kode Satker</th><th>Nama Satker</th><th>Pimpinan</th><th>Telepon</th></tr></thead><tbody>${satkerHtml}</tbody></table>
        <h4>2. Daftar Personel (NRP) — (${personelRows.length} Data)</h4>
        <table><thead><tr><th>No</th><th>NRP / NIP</th><th>Nama Lengkap</th><th>Pangkat</th><th>Jabatan</th><th>Satker</th></tr></thead><tbody>${personelHtml}</tbody></table>
        <h4>3. Daftar Kategori Aset BMN — (${kategoriRows.length} Data)</h4>
        <table><thead><tr><th>No</th><th>Kode Kategori</th><th>Nama Kategori</th><th>Masa Manfaat</th></tr></thead><tbody>${kategoriHtml}</tbody></table>
        <h4>4. Daftar Vendor Pelaksana — (${vendorRows.length} Data)</h4>
        <table><thead><tr><th>No</th><th>Nama Vendor</th><th>NPWP</th><th>Telepon</th><th>Alamat</th><th>Status</th></tr></thead><tbody>${vendorHtml}</tbody></table>
        <h4>5. Daftar Lokasi Penempatan (DIR / Ruangan) — (${lokasiRows.length} Data)</h4>
        <table><thead><tr><th>No</th><th>Kode Ruangan</th><th>Nama Ruangan</th></tr></thead><tbody>${lokasiHtml}</tbody></table>`;
    } else {
      const targetYear = Number(req.query.tahun) || new Date().getFullYear();
      judul = `Laporan Inventaris & Depresiasi Aset TIK (BMN) - Tahun ${targetYear}`;
      const [assets] = await pool.query(
        'SELECT a.*, l.nama_ruangan AS nama_lokasi FROM aset_tik a LEFT JOIN lokasi_penempatan l ON a.id_lokasi = l.id_lokasi WHERE a.removed = 0'
      );
      thead = '<tr><th>No</th><th>Kode BMN</th><th>Nama Perangkat</th><th>Merk/Tipe</th><th>Lokasi (DIR)</th><th>Tgl Perolehan</th><th>Masa Manfaat</th><th>Nilai Perolehan</th><th>Penyusutan/Thn</th><th>Akum. Penyusutan</th><th>Nilai Buku</th><th>Kondisi</th><th>Status</th></tr>';
      let sumAcq = 0;
      let sumAnnual = 0;
      let sumAccum = 0;
      let sumBook = 0;
      tbody = assets
        .map((a, idx) => {
          const acq = Number(a.nilai_perolehan || 0);
          const usefulLife = Math.max(1, Number(a.masa_manfaat_thn || 5));
          const acqYear = a.tgl_perolehan ? new Date(a.tgl_perolehan).getFullYear() : targetYear;
          const elapsed = Math.max(0, targetYear - acqYear);
          const annualDep = Math.round(acq / usefulLife);
          const book = Math.max(0, Math.round(acq - (acq / usefulLife) * elapsed));
          const accumDep = Math.max(0, acq - book);
          sumAcq += acq;
          sumAnnual += annualDep;
          sumAccum += accumDep;
          sumBook += book;
          const tglStr = a.tgl_perolehan ? new Date(a.tgl_perolehan).toLocaleDateString('id-ID') : '-';
          return `<tr>
            <td>${idx + 1}</td><td>${a.kode_bmn}</td><td>${a.nama_perangkat}</td><td>${a.merk_tipe}</td>
            <td>${a.nama_lokasi || '-'}</td>
            <td class="nowrap">${tglStr}</td>
            <td class="nowrap">${a.masa_manfaat_thn || '-'} Thn</td>
            <td class="nowrap">Rp ${acq.toLocaleString('id-ID')}</td>
            <td class="nowrap">Rp ${annualDep.toLocaleString('id-ID')}</td>
            <td class="nowrap">Rp ${accumDep.toLocaleString('id-ID')}</td>
            <td class="nowrap">Rp ${book.toLocaleString('id-ID')}</td>
            <td>${a.kondisi}</td><td>${a.status_operasional}</td>
          </tr>`;
        })
        .join('');
      tbody += `<tr style="font-weight:bold;background:#f5f5f5;">
        <td colspan="7" style="text-align:right;">TOTAL (${assets.length} Aset)</td>
        <td class="nowrap">Rp ${sumAcq.toLocaleString('id-ID')}</td>
        <td class="nowrap">Rp ${sumAnnual.toLocaleString('id-ID')}</td>
        <td class="nowrap">Rp ${sumAccum.toLocaleString('id-ID')}</td>
        <td class="nowrap">Rp ${sumBook.toLocaleString('id-ID')}</td>
        <td colspan="2"></td>
      </tr>`;
    }

    const now = new Date();
    const romanMonths = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
    const kodeMap = {
      'inventaris-depresiasi': 'INV-BMN',
      'sirkulasi-mutasi': 'SIRK-BAST',
      'pemeliharaan-qc': 'HAR-QC',
      'audit-kmeans': 'KMEANS-AUDIT',
      'rekonsiliasi-bar': 'BAR-REKON',
      'data-master': 'MASTER-BMN',
    };
    const descMap = {
      'inventaris-depresiasi':
        'Dokumen ini merupakan laporan resmi rekapitulasi inventarisasi serta perhitungan nilai buku dan penyusutan Barang Milik Negara (BMN) perangkat Teknologi Informasi dan Komunikasi di lingkungan Bidang Teknologi Informasi dan Komunikasi (BID TIK) Polda D.I. Yogyakarta. Penyusunan laporan ini berpedoman pada ketentuan penatausahaan dan penyusutan BMN (PMK Nomor 181/PMK.06/2016) sebagai bahan pertanggungjawaban administratif, pengendalian aset, serta dasar perencanaan pengadaan dan penghapusan perangkat.',
      'sirkulasi-mutasi':
        'Dokumen ini merupakan laporan resmi pertanggungjawaban sirkulasi peminjaman dan mutasi penempatan perangkat Barang Milik Negara (BMN) di lingkungan Bidang Teknologi Informasi dan Komunikasi (BID TIK) Polda D.I. Yogyakarta. Dokumen ini diterbitkan sebagai bukti tertib administrasi serah terima melalui Berita Acara Serah Terima (BAST), pemantauan status penguasaan perangkat antar Satuan Kerja maupun personel, serta pengendalian ketepatan waktu pengembalian aset dinas.',
      'pemeliharaan-qc':
        'Dokumen ini merupakan laporan resmi pelaksanaan pemeliharaan, perbaikan, penerbitan Surat Perintah Kerja (SPK) kepada rekanan pelaksana, serta hasil uji kelayakan teknis (Quality Control) atas perangkat TIK Barang Milik Negara (BMN) pada BID TIK Polda D.I. Yogyakarta. Laporan ini berfungsi sebagai instrumen pengawasan mutu layanan perbaikan, akuntabilitas realisasi anggaran pemeliharaan, dan dasar evaluasi kelaikan operasional perangkat dinas.',
      'audit-kmeans':
        'Dokumen ini merupakan laporan resmi hasil analisis pemetaan risiko dan deteksi dini indikasi penyimpangan pengelolaan Barang Milik Negara (BMN) pada BID TIK Polda D.I. Yogyakarta menggunakan metode K-Means Clustering. Laporan ini disusun sebagai bahan pendukung pengawasan internal dan tindak lanjut audit investigatif pimpinan dalam menjaga transparansi, efisiensi biaya pemeliharaan, serta kepatuhan pemanfaatan aset dinas.',
      'rekonsiliasi-bar':
        'Dokumen ini merupakan laporan resmi hasil pelaksanaan stock opname dan penyusunan Berita Acara Rekonsiliasi (BAR) Barang Milik Negara (BMN) pada BID TIK Polda D.I. Yogyakarta. Dokumen ini menjadi acuan resmi pencocokan antara catatan pembukuan inventaris sistem dengan kondisi fisik serta keberadaan aset di lapangan guna menjamin keakuratan dan keabsahan laporan aset instansi.',
      'data-master':
        'Dokumen ini merupakan laporan resmi daftar induk referensi tata kelola Barang Milik Negara (BMN) di lingkungan BID TIK Polda D.I. Yogyakarta, yang mencakup rincian Satuan Kerja, Personel penanggung jawab, Klasifikasi Kategori Aset, serta Vendor pelaksana mitra pemeliharaan. Dokumen ini digunakan sebagai standar rujukan administratif dalam seluruh proses penatausahaan, distribusi, dan pemeliharaan perangkat TIK.',
    };
    const docDesc =
      descMap[jenis] ||
      'Dokumen ini merupakan laporan resmi administrasi pengelolaan Barang Milik Negara (BMN) di lingkungan Bidang Teknologi Informasi dan Komunikasi (BID TIK) Polda D.I. Yogyakarta.';
    const kodeLap = kodeMap[jenis] || 'UMUM';
    const pad2 = (n) => String(n).padStart(2, '0');
    const noLaporan = `LAP/${kodeLap}/BID-TIK/${romanMonths[now.getMonth()]}/${now.getFullYear()}/${pad2(now.getDate())}${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    const tglCetak = now.toLocaleDateString('id-ID', {
      weekday: 'long',
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    });
    const jamCetak = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())} WIB`;
    const tglTtd = now.toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' });
    const escHtml = (v) =>
      String(v || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const rawInstansi = req.query.instansi === 'KEPOLISIAN DAERAH D.I. YOGYAKARTA' ? '' : req.query.instansi;
    const kopInstansi = escHtml(rawInstansi || 'DAERAH ISTIMEWA YOGYAKARTA');
    const kopSatker = escHtml(req.query.satker || 'BIDANG TEKNOLOGI INFORMASI DAN KOMUNIKASI (BID TIK)');
    const kopAlamat = escHtml(req.query.alamat || 'Jl. Ringroad Utara, Condongcatur, Depok, Sleman, D.I. Yogyakarta 55283');
    const jabatanTtd = escHtml(req.query.jabatan || 'Kepala Bidang TIK Polda D.I. Yogyakarta');
    const pangkatTtd = escHtml(req.query.pangkat || '');
    const namaTtd = escHtml(req.query.nama || 'Subbagrenmin / Pejabat Berwenang');
    const nrpTtd = escHtml(req.query.nrp || '');
    const pangkatNrpLine = [pangkatTtd, nrpTtd ? `NRP ${nrpTtd}` : ''].filter(Boolean).join(' · ');

    const logoPolda = getReportLogoUri('Lambang_Polda_DIY.png');
    const logoTik = getReportLogoUri('TIK_POLRI.png');
    const logoHologram = getReportLogoUri('Hologram_SIM_ASET.jpg');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>${judul}</title>
      <style>
        *{box-sizing:border-box}
        body{font-family:Arial,sans-serif;padding:28px 34px;color:#111;margin:0}
        .kop{display:flex;align-items:center;justify-content:space-between;border-bottom:3px double #000;padding-bottom:12px;margin-bottom:18px;gap:14px}
        .kop-logo{width:64px;height:64px;object-fit:contain}
        .kop-text{flex:1;text-align:center;line-height:1.35}
        .kop-text .instansi{font-size:14px;font-weight:700;letter-spacing:0.3px}
        .kop-text .satker{font-size:15px;font-weight:700}
        .kop-text .alamat{font-size:11px;color:#333;margin-top:2px}
        .judul-wrap{text-align:center;margin-bottom:12px}
        .judul-wrap h3{margin:0 0 4px;text-transform:uppercase;font-size:15px;letter-spacing:0.4px}
        .judul-wrap .nomor{font-size:12px;font-weight:600;color:#222}
        .doc-desc{text-align:left;font-size:12px;line-height:1.55;color:#1e293b;margin-bottom:14px}
        .meta{display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:4px;padding:8px 12px;font-size:11.5px;margin-bottom:14px}
        table{width:100%;border-collapse:collapse;margin-top:10px}
        th,td{border:1px solid #333;padding:7px 8px;font-size:11.5px;text-align:left}
        th{background:#f0f0f0;font-weight:700}
        .nowrap{white-space:nowrap}
        .ttd-wrap{margin-top:34px;display:flex;justify-content:flex-end}
        .ttd-box{width:270px;text-align:center;font-size:12px;line-height:1.5}
        .ttd-space{height:64px}
        .doc-footer{margin-top:28px;padding-top:12px;border-top:1px dashed #94a3b8;display:flex;align-items:center;gap:14px;font-size:10.5px;color:#475569;line-height:1.45}
        .holo-img{flex-shrink:0;width:86px;height:86px;object-fit:contain;border-radius:50%}
        @media print{body{padding:14px 18px;-webkit-print-color-adjust:exact;print-color-adjust:exact}}
      </style>
      </head><body>
      <div class="kop">
        ${logoPolda ? `<img class="kop-logo" src="${logoPolda}" alt="Logo Polda DIY" />` : '<div class="kop-logo"></div>'}
        <div class="kop-text">
          <div class="instansi">KEPOLISIAN NEGARA REPUBLIK INDONESIA</div>
          <div class="instansi">${kopInstansi}</div>
          <div class="satker">${kopSatker}</div>
          <div class="alamat">${kopAlamat}</div>
        </div>
        ${logoTik ? `<img class="kop-logo" src="${logoTik}" alt="Logo TIK Polri" />` : '<div class="kop-logo"></div>'}
      </div>
      <div class="judul-wrap">
        <h3>${judul}</h3>
        <div class="nomor">Nomor: ${noLaporan}</div>
      </div>
      <div class="doc-desc">${docDesc}</div>
      <div style="margin:10px 0 12px;font-size:11.5px;line-height:1.5;">
        <strong>Menimbang:</strong> Bahwa dalam rangka menjamin tertib administrasi, akuntabilitas pengelolaan, serta pengawasan Barang Milik Negara (BMN) pada Bidang Teknologi Informasi dan Komunikasi (BID TIK) Polda D.I. Yogyakarta, dipandang perlu menyusun dan menetapkan laporan resmi hasil pengelolaan aset TIK.
        <br/><br/>
        <strong>Dasar:</strong>
        <ol style="margin:4px 0 8px 18px;padding:0;">
          <li>Peraturan Pemerintah Nomor 27 Tahun 2014 tentang Pengelolaan Barang Milik Negara/Daerah sebagaimana telah diubah dengan PP Nomor 28 Tahun 2020.</li>
          <li>Peraturan Kepolisian Negara Republik Indonesia tentang Tata Kelola Teknologi Informasi dan Komunikasi serta Pengawasan Internal di Lingkungan Polri.</li>
          <li>Hasil pencatatan, verifikasi operasional, dan rekapitulasi data pada Sistem Informasi Manajemen Aset (SIM-ASET) BID TIK Polda D.I. Yogyakarta.</li>
        </ol>
        <strong>Memutuskan / Menetapkan:</strong> Mengesahkan data dan rincian laporan sebagaimana tercantum pada tabel di bawah ini sebagai dokumen resmi pertanggungjawaban administrasi dan pengawasan aset TIK di lingkungan BID TIK Polda D.I. Yogyakarta.
      </div>
      ${customBodyHtml || `<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`}
      <p style="margin-top:16px;font-size:11.5px;line-height:1.6;text-align:justify;">
        Demikian laporan ini dibuat dengan sebenar-benarnya berdasarkan data operasional yang tercatat pada Sistem Informasi Manajemen Aset &amp; Inventaris BMN (SIM-ASET) Bidang Teknologi Informasi dan Komunikasi (BID TIK) Polda D.I. Yogyakarta, untuk dipergunakan sebagaimana mestinya sebagai bahan pertanggungjawaban administrasi, evaluasi manajerial, serta pengawasan internal di lingkungan Polda D.I. Yogyakarta. Apabila di kemudian hari ditemukan kekeliruan atau perubahan data, akan dilakukan penyesuaian dan perbaikan sebagaimana mestinya sesuai ketentuan yang berlaku.
      </p>
      <div class="ttd-wrap">
        <div class="ttd-box">
          <div>Yogyakarta, ${tglTtd}</div>
          <div><strong>Mengetahui,</strong></div>
          <div><strong>${jabatanTtd}</strong></div>
          <div class="ttd-space"></div>
          <div><span style="display:inline-block;border-bottom:1px solid #333;padding-bottom:5px;margin-bottom:4px;font-weight:700">${namaTtd}</span></div>
          ${pangkatTtd ? `<div style="font-size:11px;color:#333;margin-top:3px">${pangkatTtd}</div>` : ''}
          ${nrpTtd ? `<div style="font-size:11px;color:#333;margin-top:1px">NRP ${nrpTtd}</div>` : ''}
        </div>
      </div>
      <div class="doc-footer">
        ${logoHologram ? `<img class="holo-img" src="${logoHologram}" alt="Segel Hologram SIM-ASET" />` : ''}
        <div>
          <div style="font-weight:700;color:#0f172a;margin-bottom:2px">Dokumen ini dicetak secara otomatis melalui sistem SIM-ASET BID TIK POLDA DIY</div>
          <div>SIM-ASET BID TIK POLDA DIY merupakan Sistem Informasi Manajemen Aset dan Inventaris Barang Milik Negara (BMN) serta Deteksi Dini Indikasi Fraud Berbasis <em>K-Means Clustering</em> pada Bidang Teknologi Informasi dan Komunikasi Kepolisian Daerah Daerah Istimewa Yogyakarta.</div>
          <div style="margin-top:3px;color:#64748b">Ref. Dokumen: ${noLaporan} · Dicetak: ${tglCetak} ${jamCetak}</div>
        </div>
      </div>
      ${req.query.preview === '1' ? '' : '<script>window.print()</script>'}</body></html>`);
  } catch (err) {
    return res.status(500).send(err.message);
  }
});

// Settings & Admin Profile compatibility endpoints (dibutuhkan ErpApp.jsx saat startup)
router.get('/setting/listAll', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const [rows] = await pool.query('SELECT * FROM settings WHERE removed = 0');
    const result = rows.map((r) => {
      let val = r.settingValue;
      const vt = (r.valueType || '').toLowerCase();
      if (vt === 'boolean') val = val === 'true' || val === '1';
      else if (vt === 'number') val = Number(val || 0);
      else if (vt === 'array' || vt === 'object') {
        try { val = JSON.parse(val || '[]'); } catch { val = []; }
      }
      return { ...r, settingValue: val };
    });
    return res.status(200).json({ success: true, result });
  } catch {
    return res.status(200).json({ success: true, result: [] });
  }
});

const DEFAULT_RBAC_PERMISSIONS = {
  admin_subbagrenmin: {
    master_data: true,
    sirkulasi: true,
    pemeliharaan: true,
    rekonsiliasi: true,
    kmeans: true,
    audit_alert: true,
    user_rbac: true,
  },
  operator_teknisi: {
    master_data: true,
    sirkulasi: true,
    pemeliharaan: true,
    rekonsiliasi: false,
    kmeans: false,
    audit_alert: false,
    user_rbac: false,
  },
  satker: {
    master_data: false,
    sirkulasi: true,
    pemeliharaan: true,
    rekonsiliasi: false,
    kmeans: false,
    audit_alert: false,
    user_rbac: false,
  },
  pengawas_internal: {
    master_data: false,
    sirkulasi: false,
    pemeliharaan: false,
    rekonsiliasi: true,
    kmeans: true,
    audit_alert: true,
    user_rbac: false,
  },
  kabid_tik: {
    master_data: false,
    sirkulasi: false,
    pemeliharaan: false,
    rekonsiliasi: true,
    kmeans: false,
    audit_alert: true,
    user_rbac: false,
  },
};

async function readRbacMatrix(pool) {
  const [setRows] = await pool.query(
    "SELECT settingValue FROM settings WHERE settingKey = 'rbac_permissions' AND removed = 0 LIMIT 1"
  );
  if (!setRows.length || !setRows[0].settingValue) return { ...DEFAULT_RBAC_PERMISSIONS };
  try {
    return { ...DEFAULT_RBAC_PERMISSIONS, ...JSON.parse(setRows[0].settingValue) };
  } catch {
    return { ...DEFAULT_RBAC_PERMISSIONS };
  }
}

router.get('/roles', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const [rows] = await pool.query(
      'SELECT id_role, kode_role AS kode, nama_role, deskripsi AS akses FROM roles ORDER BY id_role ASC'
    );
    const matrix = await readRbacMatrix(pool);
    const result = rows.map((r) => ({
      ...r,
      permissions: matrix[r.kode] || DEFAULT_RBAC_PERMISSIONS[r.kode] || {},
    }));
    return res.status(200).json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.patch('/roles/:id', requireAuth, requireRole(['admin_subbagrenmin']), async (req, res) => {
  try {
    const { id } = req.params;
    const { nama_role, akses, permissions } = req.body || {};
    const pool = await getPool();

    const [roleRows] = await pool.query('SELECT * FROM roles WHERE id_role = ? LIMIT 1', [id]);
    if (!roleRows.length) {
      return res.status(404).json({ success: false, message: 'Peran tidak ditemukan' });
    }
    const role = roleRows[0];

    if (nama_role !== undefined || akses !== undefined) {
      await pool.query(
        'UPDATE roles SET nama_role = ?, deskripsi = ? WHERE id_role = ?',
        [nama_role ?? role.nama_role, akses ?? role.deskripsi, id]
      );
    }

    const matrix = await readRbacMatrix(pool);
    if (permissions && typeof permissions === 'object') {
      matrix[role.kode_role] = { ...(matrix[role.kode_role] || {}), ...permissions };
      const jsonVal = JSON.stringify(matrix);
      const [existing] = await pool.query(
        "SELECT _id FROM settings WHERE settingKey = 'rbac_permissions' LIMIT 1"
      );
      if (existing.length) {
        await pool.query(
          "UPDATE settings SET settingValue = ?, valueType = 'object', removed = 0 WHERE _id = ?",
          [jsonVal, existing[0]._id]
        );
      } else {
        const newId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
        await pool.query(
          "INSERT INTO settings (_id, settingCategory, settingKey, settingValue, valueType, removed) VALUES (?, 'rbac_settings', 'rbac_permissions', ?, 'object', 0)",
          [newId, jsonVal]
        );
      }
    }

    await logActivity(req.user?.id_user, `Ubah hak akses RBAC (${nama_role || role.nama_role})`, req);
    return res.status(200).json({
      success: true,
      result: {
        id_role: Number(id),
        kode: role.kode_role,
        nama_role: nama_role ?? role.nama_role,
        akses: akses ?? role.deskripsi,
        permissions: matrix[role.kode_role] || {},
      },
      message: 'Hak akses RBAC berhasil diperbarui',
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Notifikasi Live Sesuai 5 Role RBAC (tanpa tabel tambahan)
router.get('/notifications', requireAuth, async (req, res) => {
  try {
    const role = req.user?.kode_role || 'admin_subbagrenmin';
    const pool = await getPool();
    const list = [];
    const fmtWaktu = (dt) => {
      if (!dt) return '-';
      const d = new Date(dt);
      if (Number.isNaN(d.getTime())) return '-';
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    if (['admin_subbagrenmin', 'operator_teknisi'].includes(role)) {
      const [sirkRows] = await pool.query(
        `SELECT id_pinjam, no_bast, kode_bmn, peminjam_satker, status_pinjam, jenis_sirkulasi, tgl_kembali_rencana,
                DATEDIFF(CURDATE(), tgl_kembali_rencana) AS diff_hari, created_at
         FROM sirkulasi_peminjaman
         WHERE removed = 0
           AND (
             status_pinjam = 'Menunggu Verifikasi'
             OR (jenis_sirkulasi = 'Peminjaman' AND status_pinjam = 'Terlambat')
             OR (jenis_sirkulasi = 'Peminjaman' AND status_pinjam = 'Dipinjam' AND tgl_kembali_rencana IS NOT NULL AND tgl_kembali_rencana <= DATE_ADD(CURDATE(), INTERVAL 3 DAY))
           )
         ORDER BY id_pinjam DESC LIMIT 10`
      );
      sirkRows.forEach((r) => {
        const isWait = r.status_pinjam === 'Menunggu Verifikasi';
        const isOverdue =
          !isWait &&
          r.jenis_sirkulasi === 'Peminjaman' &&
          (r.status_pinjam === 'Terlambat' || (r.diff_hari !== null && Number(r.diff_hari) > 0));
        const titleStatus = isWait
          ? 'Menunggu Verifikasi'
          : isOverdue
            ? 'Terlambat / Lewat Jatuh Tempo'
            : 'Mendekati Jatuh Tempo';
        list.push({
          id: `sirk-${r.id_pinjam}`,
          kategori: 'Sirkulasi & BAST',
          title: `${r.no_bast} (${titleStatus})`,
          desc: `Perangkat ${r.kode_bmn || '-'} - ${r.peminjam_satker || '-'}`,
          tag: isWait ? 'Verifikasi' : isOverdue ? 'Terlambat' : 'Jatuh Tempo',
          color: isOverdue ? '#cf1322' : '#d48806',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/sirkulasi',
        });
      });

      const [pemRows] = await pool.query(
        `SELECT id_servis, no_tiket, kode_bmn, status_qc, created_at
         FROM pemeliharaan_aset
         WHERE removed = 0 AND status_qc IN ('Menunggu QC', 'Servis Ulang')
         ORDER BY id_servis DESC LIMIT 10`
      );
      pemRows.forEach((r) => {
        list.push({
          id: `pem-${r.id_servis}`,
          kategori: 'Pemeliharaan & QC',
          title: `${r.no_tiket} (${r.status_qc})`,
          desc: `Kode BMN ${r.kode_bmn || '-'} perlu tindak lanjut teknis`,
          tag: r.status_qc,
          color: r.status_qc === 'Servis Ulang' ? '#cf1322' : '#d48806',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/pemeliharaan',
        });
      });

      const [pemDoneRows] = await pool.query(
        `SELECT id_servis, no_tiket, kode_bmn, status_qc, tgl_selesai, created_at
         FROM pemeliharaan_aset
         WHERE removed = 0
           AND (status_qc = 'Lolos QC' OR status_verifikasi = 'Selesai')
           AND COALESCE(tgl_selesai, DATE(created_at)) >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
         ORDER BY id_servis DESC LIMIT 5`
      );
      pemDoneRows.forEach((r) => {
        const dt = r.tgl_selesai || r.created_at;
        list.push({
          id: `pem-selesai-${r.id_servis}`,
          kategori: 'Pemeliharaan & QC',
          title: `${r.no_tiket} (Aset Selesai Perbaikan)`,
          desc: `Perangkat ${r.kode_bmn || '-'} telah selesai diperbaiki (${r.status_qc || 'Selesai'})`,
          tag: 'Selesai Perbaikan',
          color: '#389e0d',
          waktu: fmtWaktu(dt),
          ts: dt ? new Date(dt).getTime() : 0,
          path: '/pemeliharaan',
        });
      });
    }

    if (role === 'satker') {
      const [sirkRows] = await pool.query(
        `SELECT id_pinjam, no_bast, kode_bmn, status_pinjam, jenis_sirkulasi, tgl_kembali_rencana,
                DATEDIFF(CURDATE(), tgl_kembali_rencana) AS diff_hari, created_at
         FROM sirkulasi_peminjaman
         WHERE removed = 0 AND jenis_sirkulasi = 'Peminjaman' AND status_pinjam IN ('Menunggu Verifikasi', 'Dipinjam', 'Terlambat')
         ORDER BY id_pinjam DESC LIMIT 10`
      );
      sirkRows.forEach((r) => {
        const isOverdue = r.status_pinjam === 'Terlambat' || (r.status_pinjam === 'Dipinjam' && r.diff_hari !== null && Number(r.diff_hari) > 0);
        const isDueSoon = r.status_pinjam === 'Dipinjam' && r.diff_hari !== null && Number(r.diff_hari) <= 0 && Number(r.diff_hari) >= -3;
        const label = isOverdue ? 'Terlambat / Jatuh Tempo' : isDueSoon ? 'Mendekati Jatuh Tempo' : r.status_pinjam;
        list.push({
          id: `satker-sirk-${r.id_pinjam}`,
          kategori: 'Sirkulasi & BAST',
          title: `${r.no_bast} (${label})`,
          desc: `Perangkat ${r.kode_bmn || '-'}`,
          tag: isOverdue ? 'Terlambat' : isDueSoon ? 'Jatuh Tempo' : r.status_pinjam,
          color: isOverdue ? '#cf1322' : isDueSoon ? '#d48806' : r.status_pinjam === 'Dipinjam' ? '#0958d9' : '#595959',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/sirkulasi',
        });
      });

      const [pemRows] = await pool.query(
        `SELECT id_servis, no_tiket, kode_bmn, status_verifikasi, created_at
         FROM pemeliharaan_aset
         WHERE removed = 0 AND status_verifikasi = 'Proses'
         ORDER BY id_servis DESC LIMIT 8`
      );
      pemRows.forEach((r) => {
        list.push({
          id: `satker-pem-${r.id_servis}`,
          kategori: 'Pemeliharaan & QC',
          title: `Tiket ${r.no_tiket} (${r.status_verifikasi})`,
          desc: `Laporan gangguan perangkat ${r.kode_bmn || '-'}`,
          tag: 'Proses',
          color: '#0958d9',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/pemeliharaan',
        });
      });

      const [pemDoneRows] = await pool.query(
        `SELECT id_servis, no_tiket, kode_bmn, status_qc, tgl_selesai, created_at
         FROM pemeliharaan_aset
         WHERE removed = 0
           AND (status_qc = 'Lolos QC' OR status_verifikasi = 'Selesai')
           AND COALESCE(tgl_selesai, DATE(created_at)) >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
         ORDER BY id_servis DESC LIMIT 5`
      );
      pemDoneRows.forEach((r) => {
        const dt = r.tgl_selesai || r.created_at;
        list.push({
          id: `satker-pem-selesai-${r.id_servis}`,
          kategori: 'Pemeliharaan & QC',
          title: `Tiket ${r.no_tiket} (Aset Selesai Perbaikan)`,
          desc: `Perangkat ${r.kode_bmn || '-'} telah selesai diperbaiki (${r.status_qc || 'Selesai'})`,
          tag: 'Selesai Perbaikan',
          color: '#389e0d',
          waktu: fmtWaktu(dt),
          ts: dt ? new Date(dt).getTime() : 0,
          path: '/pemeliharaan',
        });
      });
    }

    if (['admin_subbagrenmin', 'pengawas_internal', 'kabid_tik'].includes(role)) {
      const whereRisk = role === 'kabid_tik' ? "AND e.tingkat_risiko = 'Merah'" : '';
      const [alertRows] = await pool.query(
        `SELECT e.id_alert, a.kode_bmn, a.nama_perangkat, e.tingkat_risiko, e.status_alert, e.created_at
         FROM early_warning_alert e JOIN aset_tik a ON e.id_aset = a.id_aset
         WHERE e.status_alert = 'Belum Diinvestigasi' ${whereRisk}
         ORDER BY e.id_alert DESC LIMIT 10`
      );
      alertRows.forEach((r) => {
        const riskLabel =
          r.tingkat_risiko === 'Merah'
            ? 'Anomali / Indikasi Fraud'
            : r.tingkat_risiko === 'Kuning'
              ? 'Waspada'
              : 'Normal';
        const riskColor =
          r.tingkat_risiko === 'Merah'
            ? '#cf1322'
            : r.tingkat_risiko === 'Kuning'
              ? '#d48806'
              : '#389e0d';
        list.push({
          id: `ew-${r.id_alert}`,
          kategori: 'Early Warning & Audit',
          title: `${r.nama_perangkat} (${r.kode_bmn})`,
          desc: `Early Warning ${riskLabel} - ${r.status_alert}`,
          tag: riskLabel,
          color: riskColor,
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/early-warning',
        });
      });
    }

    if (['pengawas_internal', 'kabid_tik'].includes(role)) {
      const [rekonRows] = await pool.query(
        `SELECT id_rekon, no_bar, satker, status_rekon, created_at
         FROM rekonsiliasi_bmn
         WHERE removed = 0 AND status_rekon IN ('Selisih Lokasi', 'Selisih Kondisi')
         ORDER BY id_rekon DESC LIMIT 6`
      );
      rekonRows.forEach((r) => {
        list.push({
          id: `rekon-${r.id_rekon}`,
          kategori: 'Rekonsiliasi BMN',
          title: `${r.no_bar} (${r.status_rekon})`,
          desc: `Temuan Stock Opname - ${r.satker}`,
          tag: r.status_rekon,
          color: '#cf1322',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/rekonsiliasi',
        });
      });
    }

    if (role === 'pengawas_internal') {
      const [lateRows] = await pool.query(
        `SELECT id_pinjam, no_bast, kode_bmn, created_at
         FROM sirkulasi_peminjaman
         WHERE removed = 0 AND jenis_sirkulasi = 'Peminjaman' AND status_pinjam = 'Terlambat'
         ORDER BY id_pinjam DESC LIMIT 6`
      );
      lateRows.forEach((r) => {
        list.push({
          id: `audit-late-${r.id_pinjam}`,
          kategori: 'Sirkulasi & BAST',
          title: `${r.no_bast} (Terlambat Kembali)`,
          desc: `Perangkat ${r.kode_bmn || '-'} melewati batas kembali`,
          tag: 'Terlambat',
          color: '#cf1322',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/sirkulasi',
        });
      });
    }

    if (role === 'kabid_tik') {
      const [auditRows] = await pool.query(
        `SELECT ai.id_audit, ai.hasil_investigasi, ai.tgl_audit AS created_at, a.kode_bmn
         FROM audit_investigasi ai
         JOIN early_warning_alert e ON ai.id_alert = e.id_alert
         JOIN aset_tik a ON e.id_aset = a.id_aset
         ORDER BY ai.id_audit DESC LIMIT 6`
      );
      auditRows.forEach((r) => {
        list.push({
          id: `audit-res-${r.id_audit}`,
          kategori: 'Audit Investigasi',
          title: `Hasil Audit ${r.kode_bmn}`,
          desc: `Status: ${r.hasil_investigasi}`,
          tag: 'Audit',
          color: '#531dab',
          waktu: fmtWaktu(r.created_at),
          ts: r.created_at ? new Date(r.created_at).getTime() : 0,
          path: '/early-warning',
        });
      });
    }

    list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return res.status(200).json({ success: true, result: list });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Indonesian Neural/Web TTS Proxy (untuk narasi Video Edukasi K-Means)
const TTS_CACHE = new Map();

function splitTtsChunks(text, maxLen = 185) {
  const sentences = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?;])\s+/);
  const chunks = [];

  const pushClauseAware = (segment) => {
    if (segment.length <= maxLen) {
      chunks.push(segment);
      return;
    }
    // Pecah berdasarkan koma terlebih dahulu agar intonasi jeda terdengar alami
    const clauses = segment.split(/(?<=,)\s+/);
    let cur = '';
    for (const cl of clauses) {
      if (cl.length > maxLen) {
        if (cur) {
          chunks.push(cur.trim());
          cur = '';
        }
        for (const w of cl.split(/\s+/)) {
          if ((cur + ' ' + w).trim().length > maxLen) {
            if (cur) chunks.push(cur.trim());
            cur = w;
          } else {
            cur = (cur + ' ' + w).trim();
          }
        }
      } else if ((cur + ' ' + cl).trim().length > maxLen) {
        if (cur) chunks.push(cur.trim());
        cur = cl;
      } else {
        cur = (cur + ' ' + cl).trim();
      }
    }
    if (cur) chunks.push(cur.trim());
  };

  let buf = '';
  for (const s of sentences) {
    if (!s) continue;
    if ((buf + ' ' + s).trim().length <= maxLen) {
      buf = (buf + ' ' + s).trim();
    } else {
      if (buf) pushClauseAware(buf);
      buf = '';
      if (s.length <= maxLen) {
        buf = s;
      } else {
        pushClauseAware(s);
      }
    }
  }
  if (buf) pushClauseAware(buf);
  return chunks;
}

router.get('/tts', async (req, res) => {
  try {
    const text = String(req.query.q || '').trim();
    if (!text) return res.status(400).send('Missing q');
    if (TTS_CACHE.has(text)) {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(TTS_CACHE.get(text));
    }

    const chunks = splitTtsChunks(text, 185);
    const bufs = [];
    for (const chunk of chunks) {
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=id&client=tw-ob&q=${encodeURIComponent(chunk)}`;
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) throw new Error(`TTS upstream ${r.status}`);
      const ab = await r.arrayBuffer();
      bufs.push(Buffer.from(ab));
    }
    const merged = Buffer.concat(bufs);
    if (TTS_CACHE.size < 120) TTS_CACHE.set(text, merged);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(merged);
  } catch (err) {
    return res.status(502).json({ success: false, message: err.message });
  }
});

router.get('/rekonsiliasi/:id/detail', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const id = Number(req.params.id);
    const [rows] = await pool.query(
      `SELECT d.id_detail_rekon, d.id_rekon, d.id_aset, d.id_lokasi_faktual, d.kondisi_faktual, d.keterangan,
              a.kode_bmn, a.nama_perangkat, a.kondisi AS kondisi_sistem, a.id_lokasi AS id_lokasi_sistem,
              l.kode_ruangan AS kode_ruangan_faktual, l.nama_ruangan AS nama_ruangan_faktual
       FROM detail_rekonsiliasi d
       JOIN aset_tik a ON d.id_aset = a.id_aset
       LEFT JOIN lokasi_penempatan l ON d.id_lokasi_faktual = l.id_lokasi
       WHERE d.id_rekon = ?
       ORDER BY d.id_detail_rekon ASC`,
      [id]
    );
    const result = rows.map((r) => {
      const kondisiOk = !r.kondisi_faktual || r.kondisi_faktual === r.kondisi_sistem;
      const lokasiOk = !r.id_lokasi_faktual || Number(r.id_lokasi_faktual) === Number(r.id_lokasi_sistem);
      return {
        ...r,
        lokasi_faktual: r.nama_ruangan_faktual
          ? `${r.kode_ruangan_faktual ? `${r.kode_ruangan_faktual} - ` : ''}${r.nama_ruangan_faktual}`
          : '-',
        status_item: kondisiOk && lokasiOk ? 'Sesuai' : 'Selisih',
      };
    });
    return res.status(200).json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, result: [], message: err.message });
  }
});

router.post('/rekonsiliasi/:id/detail', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const idRekon = Number(req.params.id);
    const { id_aset, id_lokasi_faktual, kondisi_faktual, keterangan } = req.body || {};
    if (!id_aset) {
      return res.status(400).json({ success: false, message: 'Aset wajib dipilih.' });
    }
    const [ins] = await pool.query(
      `INSERT INTO detail_rekonsiliasi (id_rekon, id_aset, id_lokasi_faktual, kondisi_faktual, keterangan)
       VALUES (?, ?, ?, ?, ?)`,
      [idRekon, Number(id_aset), id_lokasi_faktual ? Number(id_lokasi_faktual) : null, kondisi_faktual || 'Baik', keterangan || null]
    );
    return res.status(200).json({ success: true, result: { id_detail_rekon: ins.insertId }, message: 'Unit berhasil ditambahkan ke BAR' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/rekonsiliasi/detail/:detailId', requireAuth, async (req, res) => {
  try {
    const pool = await getPool();
    const detailId = Number(req.params.detailId);
    await pool.query('DELETE FROM detail_rekonsiliasi WHERE id_detail_rekon = ?', [detailId]);
    return res.status(200).json({ success: true, message: 'Unit berhasil dihapus dari BAR' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Generic CRUD Routes untuk semua entitas PRD
const guardEntity = (req, res, next) => {
  if (req.params.entity === 'users' || crud.ENTITY_CONFIG[req.params.entity]) return next();
  return next('route');
};

router.get('/:entity/list', requireAuth, guardEntity, crud.listEntity);
router.get('/:entity/listAll', requireAuth, guardEntity, crud.listEntity);
router.get('/:entity/search', requireAuth, guardEntity, crud.searchEntity);
router.get('/:entity/read/:id', requireAuth, guardEntity, crud.readEntity);
router.post('/:entity/create', requireAuth, guardEntity, crud.createEntity);
router.patch('/:entity/update/:id', requireAuth, guardEntity, crud.updateEntity);
router.delete('/:entity/delete/:id', requireAuth, guardEntity, crud.deleteEntity);

module.exports = router;

