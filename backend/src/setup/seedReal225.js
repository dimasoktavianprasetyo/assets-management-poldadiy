require('dotenv').config({ path: '.env' });
const { getPool } = require('../config/db');

async function seedReal225() {
  const pool = await getPool();

  const [asets] = await pool.query(
    'SELECT id_aset, kode_bmn, nama_perangkat, nilai_perolehan, id_lokasi, kondisi FROM aset_tik WHERE removed = 0 ORDER BY id_aset ASC'
  );
  if (asets.length === 0) {
    console.log('⚠️ Tabel aset_tik kosong.');
    return;
  }

  const [vendors] = await pool.query('SELECT id_vendor, nama_vendor FROM vendor_pelaksana');
  const vList = vendors.length > 0 ? vendors : [
    { id_vendor: 1, nama_vendor: 'PT Jogja Solusi Telematika' },
    { id_vendor: 2, nama_vendor: 'CV Mataram Network Abadi' },
    { id_vendor: 3, nama_vendor: 'PT Nusantara Radio Mandiri' },
  ];

  const damages = [
    'Pembersihan rutin & kalibrasi sistem',
    'Penggantian modul power supply',
    'Perbaikan antena & modul RF TX/RX',
    'Penggantian baterai & SSD NVMe',
    'Servis ulang board SFP+ & cooling fan',
    'Kalibrasi frekuensi & penggantian IC audio',
    'Update firmware & penggantian konektor LAN',
    'Penggantian LCD panel & engsel',
    'Perbaikan port PoE & reset konfigurasi',
    'Penggantian kapasitor & thermal paste',
  ];

  const satkers = [
    'Subbagrenmin BID TIK',
    'Subbidtekkom BID TIK',
    'Subbidtekinfo BID TIK',
    'Direktorat Lalu Lintas',
    'Polresta Yogyakarta',
  ];

  // 1. Seed 45 Pemeliharaan Aset dari 225 aset riil
  let insertedPem = 0;
  for (let i = 1; i <= 45; i++) {
    const aset = asets[(i * 4) % asets.length];
    const v = vList[i % vList.length];
    const dmg = damages[i % damages.length];
    const isProses = i % 5 === 0;
    const qc = isProses ? (i % 10 === 0 ? 'Servis Ulang' : 'Menunggu QC') : 'Lolos QC';
    const status = isProses ? 'Proses' : 'Selesai';
    const bulan = String(((i - 1) % 11) + 1).padStart(2, '0');
    const tglLapor = `2026-${bulan}-${String((i % 20) + 1).padStart(2, '0')}`;
    const tglSelesai = isProses ? null : `2026-${bulan}-${String((i % 20) + 5).padStart(2, '0')}`;
    const biaya = (12 + (i % 18) * 3) * 100000;
    const noTiket = `TIK-2026-${String(200 + i).padStart(3, '0')}`;
    const noSpk = `SPK/${200 + i}/2026`;

    const [res] = await pool.query(
      `INSERT IGNORE INTO pemeliharaan_aset
       (no_tiket, id_aset, kode_bmn, id_vendor, vendor, id_petugas, jenis_kerusakan, no_spk, status_qc, total_biaya, status_verifikasi, tgl_lapor, tgl_selesai)
       VALUES (?, ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?)`,
      [noTiket, aset.id_aset, aset.kode_bmn, v.id_vendor, v.nama_vendor, dmg, noSpk, qc, biaya, status, tglLapor, tglSelesai]
    );
    if (res.affectedRows > 0) insertedPem++;
  }

  // Sinkronkan status_operasional & kondisi aset yang masih Proses servis
  await pool.query(
    "UPDATE aset_tik a JOIN pemeliharaan_aset p ON a.id_aset = p.id_aset SET a.status_operasional = 'Dalam Servis', a.kondisi = 'RR' WHERE p.status_verifikasi = 'Proses'"
  );

  // 2. Seed 25 Sirkulasi Peminjaman & Detail Peminjaman dari 225 aset riil
  let insertedSirk = 0;
  for (let i = 1; i <= 25; i++) {
    const aset = asets[(i * 7) % asets.length];
    const satker = satkers[i % satkers.length];
    const idPersonel = (i % 4) + 1;
    const jenis = i % 6 === 0 ? 'Mutasi' : 'Peminjaman';
    const isTerlambat = i % 7 === 0;
    const isDipinjam = i % 5 === 0 && !isTerlambat;
    const statusPinjam = isTerlambat ? 'Terlambat' : isDipinjam ? 'Dipinjam' : 'Selesai';
    const bulan = String(((i - 1) % 11) + 1).padStart(2, '0');
    const tglPinjam = `2026-${bulan}-02`;
    const tglRencana = `2026-${bulan}-15`;
    const tglAktual = statusPinjam === 'Selesai' ? `2026-${bulan}-14` : null;
    const noBast = `BAST/TIK/2026/${String(100 + i).padStart(3, '0')}`;
    const sprin = `SPRIN/${100 + i}/2026`;

    const [res] = await pool.query(
      `INSERT IGNORE INTO sirkulasi_peminjaman
       (no_bast, jenis_sirkulasi, no_surat_perintah, id_personel, peminjam_satker, id_petugas, kode_bmn, tgl_pinjam, tgl_kembali_rencana, tgl_kembali_aktual, kondisi_keluar, kondisi_kembali, status_pinjam, keperluan_dinas)
       VALUES (?, ?, ?, ?, ?, 2, ?, ?, ?, ?, 'Baik', ?, ?, 'Dukungan operasional & giat lapangan BID TIK')`,
      [noBast, jenis, sprin, idPersonel, satker, aset.kode_bmn, tglPinjam, tglRencana, tglAktual, statusPinjam === 'Selesai' ? 'Baik' : null, statusPinjam]
    );
    if (res.affectedRows > 0) {
      insertedSirk++;
      await pool.query('INSERT IGNORE INTO detail_peminjaman (id_pinjam, id_aset) VALUES (?, ?)', [res.insertId, aset.id_aset]);
    }
  }

  // 3. Seed 1 Rekonsiliasi BMN berisi seluruh 225 aset riil
  await pool.query('SET FOREIGN_KEY_CHECKS=0');
  await pool.query('DELETE FROM detail_rekonsiliasi');
  await pool.query('DELETE FROM rekonsiliasi_bmn');
  await pool.query('SET FOREIGN_KEY_CHECKS=1');

  const [insRek] = await pool.query(
    `INSERT INTO rekonsiliasi_bmn (no_bar, periode, tahun, id_satker, satker, status_rekon, catatan, tgl_rekon)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['BAR/SEM-II/2026', 'Semester II', 2026, 1, 'Subbagrenmin BID TIK', 'Sesuai', 'Stock opname & rekonsiliasi seluruh 225 unit BMN BID TIK', '2026-11-26']
  );
  const idRekon = insRek.insertId;
  const detailRows = asets.map((a) => [idRekon, a.id_aset, a.id_lokasi || 1, a.kondisi || 'Baik', 'Sesuai data inventaris SIM-ASET']);
  if (detailRows.length > 0) {
    await pool.query(
      'INSERT INTO detail_rekonsiliasi (id_rekon, id_aset, id_lokasi_faktual, kondisi_faktual, keterangan) VALUES ?',
      [detailRows]
    );
  }
  const insertedRek = 1;

  console.log(`✅ Seed selesai: +${insertedPem} pemeliharaan_aset, +${insertedSirk} sirkulasi_peminjaman, +${insertedRek} rekonsiliasi_bmn.`);
}

if (require.main === module) {
  seedReal225()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Seed error:', err.message);
      process.exit(1);
    });
}

module.exports = { seedReal225 };
