require('dotenv').config({ path: '.env' });
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { getPool } = require('../config/db');

async function initDatabase() {
  const pool = await getPool();
  const schemaPath = path.join(__dirname, 'schema_21_tables.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');

  await pool.query(sql);
  console.log('✅ 21 Tabel Relasional MySQL berhasil dibuat/diverifikasi.');

  // Auto-seed dinonaktifkan agar data tidak ter-seed otomatis saat server start
  if (process.env.AUTO_SEED !== 'true') {
    return;
  }

  // 1. Seed 5 Roles
  const [existingRoles] = await pool.query('SELECT COUNT(*) AS cnt FROM roles');
  if (existingRoles[0].cnt === 0) {
    await pool.query(`
      INSERT INTO roles (id_role, kode_role, nama_role, deskripsi) VALUES
      (1, 'admin_subbagrenmin', 'Admin Subbagrenmin', 'Kelola user & RBAC, master data, aset TIK, SPK & biaya, rekonsiliasi, cetak laporan'),
      (2, 'operator_teknisi', 'Operator / Teknisi (Tekkom & Tekinfo)', 'Verifikasi pinjam/mutasi, BAST digital, diagnosis tiket, Uji QC, BAST servis'),
      (3, 'satker', 'Satker / Personel Pengguna', 'Lihat stok perangkat, ajukan pinjam/mutasi, lapor tiket gangguan, konfirmasi terima'),
      (4, 'pengawas_internal', 'Pengawas Internal (Auditor)', 'Pantau histori, eksekusi Engine K-Means (K=3), verifikasi alert & audit_investigasi'),
      (5, 'kabid_tik', 'Kepala Bidang TIK (Pimpinan)', 'Executive Early Warning Dashboard, tinjau rekomendasi audit, setujui laporan PDF')
    `);
    console.log('✅ 5 Role RBAC berhasil di-seed.');
  }

  // 2. Seed Default Users (admin@polda-diy.polri.go.id / adminpoldadiy!2026 + contoh 4 role lain)
  const [existingUsers] = await pool.query('SELECT COUNT(*) AS cnt FROM users');
  if (existingUsers[0].cnt === 0) {
    const adminHash = bcrypt.hashSync('adminpoldadiy!2026', 10);
    const hash = bcrypt.hashSync('admin123', 10);
    await pool.query(
      `INSERT INTO users (id_role, nama, email, password_hash, status, enabled) VALUES
      (1, 'Admin Subbagrenmin BID TIK', 'admin@polda-diy.polri.go.id', ?, 'Aktif', 1),
      (2, 'Bripka Andi Pratama', 'teknisi@polda-diy.polri.go.id', ?, 'Aktif', 1),
      (3, 'Iptu Budi Santoso', 'satker@polda-diy.polri.go.id', ?, 'Aktif', 1),
      (4, 'Kompol Hendra Wijaya', 'auditor@polda-diy.polri.go.id', ?, 'Aktif', 1),
      (5, 'Kombes Pol Ahmad Fauzi', 'kabid@polda-diy.polri.go.id', ?, 'Aktif', 1)`,
      [adminHash, hash, hash, hash, hash]
    );
    console.log('✅ 5 User default (admin@polda-diy.polri.go.id / adminpoldadiy!2026) berhasil di-seed.');
  }

  // 3. Seed Master Data, Aset TIK, Pemeliharaan, & Sirkulasi jika masih kosong
  const [existingAset] = await pool.query('SELECT COUNT(*) AS cnt FROM aset_tik');
  if (existingAset[0].cnt === 0) {
    await pool.query(`
      INSERT INTO satuan_kerja (kode_satker, nama_satker, pimpinan_satker, telepon) VALUES
      ('SAT-01', 'Subbagrenmin BID TIK', 'Kompol Rini Hartati', '0274-884401'),
      ('SAT-02', 'Subbidtekkom BID TIK', 'AKBP Dedi Kusuma', '0274-884402'),
      ('SAT-03', 'Subbidtekinfo BID TIK', 'AKBP Eko Prasetyo', '0274-884403'),
      ('SAT-04', 'Direktorat Lalu Lintas (Ditlantas)', 'Kombes Pol Arifin', '0274-884410'),
      ('SAT-05', 'Polresta Yogyakarta', 'Kombes Pol Aditya', '0274-512511')
    `);

    await pool.query(`
      INSERT INTO personel (id_satker, satker, nrp, nama_lengkap, pangkat, jabatan, telepon) VALUES
      (1, 'Subbagrenmin BID TIK', '85040112', 'Siti Rahmawati', 'PENATA I', 'Paur Renmin', '081227001101'),
      (2, 'Subbidtekkom BID TIK', '88090234', 'Andi Pratama', 'BRIPKA', 'Teknisi Jaringan Radio', '081227001102'),
      (3, 'Subbidtekinfo BID TIK', '87050345', 'Budi Santoso', 'IPTU', 'Panit Sistem Informasi', '081227001103'),
      (4, 'Direktorat Lalu Lintas', '89010456', 'Wahyu Nugroho', 'BRIGADIR', 'Operator Command Center', '081227001104')
    `);

    await pool.query(`
      INSERT INTO kategori_aset (kode_kategori, nama_kategori, masa_manfaat_default, keterangan) VALUES
      ('3.10.01', 'Perangkat Pengolah Data & Server', 8, 'Server rack, storage, UPS'),
      ('3.10.02', 'Perangkat Jaringan & Komunikasi', 5, 'Router, Switch Core, Firewall, Access Point'),
      ('3.05.01', 'Komputer & Laptop Dinas', 4, 'PC Workstation, Laptop Operasional'),
      ('3.06.02', 'Perangkat Radio HT & Alkom', 4, 'HT Digital Trunking, Repeater')
    `);

    await pool.query(`
      INSERT INTO sub_kategori_aset (id_kategori, nama_sub_kategori) VALUES
      (1, 'Server Rackmount'),
      (2, 'Router & Switch Core'),
      (3, 'Laptop Operasional'),
      (4, 'Handy Talky Digital')
    `);

    await pool.query(`
      INSERT INTO lokasi_penempatan (kode_ruangan, nama_ruangan, gedung, lantai, penanggung_jawab) VALUES
      ('DIR-01', 'Ruang Server & NOC', 'Gedung BID TIK', 'Lantai 1', 'AKBP Eko Prasetyo'),
      ('DIR-02', 'Ruang Command Center 110', 'Gedung Utama Polda DIY', 'Lantai 2', 'AKBP Dedi Kusuma'),
      ('DIR-03', 'Gudang Logistik Subbagrenmin', 'Gedung BID TIK', 'Lantai 1', 'Kompol Rini Hartati'),
      ('DIR-04', 'Pos Pengamanan Terpadu', 'Posko Operasi', 'Lantai 1', 'Bripka Andi Pratama')
    `);

    await pool.query(`
      INSERT INTO vendor_pelaksana (nama_vendor, npwp, telepon, alamat, status_vendor) VALUES
      ('PT Jogja Solusi Telematika', '01.234.567.8-541.000', '0274-550123', 'Jl. Magelang KM 5, Sleman, DIY', 'Aktif'),
      ('CV Mataram Network Abadi', '02.345.678.9-542.000', '0274-560456', 'Jl. Gejayan No. 18, Yogyakarta', 'Aktif'),
      ('PT Nusantara Radio Mandiri', '03.456.789.0-543.000', '0274-570789', 'Jl. Solo KM 8, Sleman, DIY', 'Aktif')
    `);

    // 10 aset dummy dihapus agar database tetap bersih (0 aset) jika di-seed ulang
  }
}

if (require.main === module) {
  initDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Init DB error:', err);
      process.exit(1);
    });
}

module.exports = { initDatabase };

