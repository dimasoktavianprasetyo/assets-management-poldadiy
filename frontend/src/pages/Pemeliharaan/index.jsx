import { useSelector } from 'react-redux';
import { goToSecureAsset } from '@/utils/urlSecurity';
import { Button } from 'antd';
import { FileTextOutlined } from '@ant-design/icons';
import { API_BASE_URL } from '@/config/serverApiConfig';
import CrudModule from '@/modules/CrudModule/CrudModule';
import DynamicForm from '@/forms/DynamicForm';

function buildDokumenPemeliharaanUrl(id) {
  const params = new URLSearchParams();
  try {
    const saved = JSON.parse(localStorage.getItem('sim_aset_bid_tik_settings') || '{}');
    if (saved.nama_instansi) params.set('instansi', saved.nama_instansi);
    if (saved.nama_satker) params.set('satker', saved.nama_satker);
    if (saved.alamat_markas) params.set('alamat', saved.alamat_markas);
    if (saved.jabatan_penandatangan) params.set('jabatan', saved.jabatan_penandatangan);
    if (saved.pangkat_kabid) params.set('pangkat', saved.pangkat_kabid);
    if (saved.nama_kabid || saved.nama_pangkat_kabid) {
      params.set('nama', saved.nama_kabid || saved.nama_pangkat_kabid);
    }
    if (saved.nrp_kabid) params.set('nrp', saved.nrp_kabid);
  } catch {
    // ignore storage errors
  }
  const qs = params.toString();
  return `${API_BASE_URL}pemeliharaan/dokumen/${id}${qs ? `?${qs}` : ''}`;
}

const fields = {
  no_tiket: {
    type: 'string',
    label: 'No. Tiket Servis',
    placeholder: 'Otomatis jika dikosongkan (TIK-2026-...)',
  },
  jenis_pemeliharaan: {
    type: 'selectWithTranslation',
    label: 'Jalur Pemeliharaan',
    required: true,
    defaultValue: 'Internal',
    hasFeedback: true,
    options: [
      { value: 'Internal', label: 'Internal (Mandiri)', color: '#08979c' },
      { value: 'Eksternal', label: 'Eksternal (Vendor)', color: '#0958d9' },
    ],
  },
  kode_bmn: {
    type: 'comboAsync',
    label: 'Kode BMN / Perangkat',
    required: true,
    entity: 'aset',
    displayLabels: ['kode_bmn', 'nama_perangkat'],
    outputValue: 'kode_bmn',
    placeholder: 'Cari Kode BMN atau nama perangkat...',
    customRender: (val, record) =>
      record?.nama_perangkat ? (
        <div>
          <a
            onClick={() => goToSecureAsset(val && record?.nup ? `${val}-${record.nup}` : val || record?.nama_perangkat || '')}
            style={{ fontWeight: 500, color: '#0f172a', textDecoration: 'underline', cursor: 'pointer' }}
          >
            {record.nama_perangkat}
          </a>
          <div style={{ fontSize: 12, color: '#64748b' }}>
            {val || '-'}{record?.nup ? ` • NUP ${record.nup}` : ''}
          </div>
        </div>
      ) : (
        val || '-'
      ),
  },
  jenis_kerusakan: {
    type: 'string',
    label: 'Diagnosis Kerusakan',
    required: true,
    placeholder: 'Contoh: Layar LCD pecah / PSU tidak menyala',
  },
  no_spk: {
    type: 'string',
    label: 'No. SPK Vendor',
    placeholder: 'Otomatis jika dikosongkan (SPK/TIK/...)',
    feedback: 'Eksternal',
    customRender: (val, record) =>
      record?.jenis_pemeliharaan === 'Internal' ? (
        <span style={{ color: '#94a3b8' }}>-</span>
      ) : (
        val || '-'
      ),
  },
  vendor: {
    type: 'comboAsync',
    label: 'Vendor Pelaksana',
    entity: 'vendor',
    displayLabels: ['nama_vendor', 'status_vendor'],
    outputValue: 'nama_vendor',
    placeholder: 'Pilih vendor atau ketik manual...',
    feedback: 'Eksternal',
    customRender: (val, record) =>
      record?.jenis_pemeliharaan === 'Internal' ? (
        <span style={{ color: '#94a3b8' }}>-</span>
      ) : (
        val || '-'
      ),
  },
  status_qc: {
    type: 'selectWithTranslation',
    label: 'Uji Kelayakan Teknis (QC)',
    required: true,
    defaultValue: 'Menunggu QC',
    options: [
      { value: 'Menunggu QC', label: 'Menunggu QC', color: '#d48806' },
      { value: 'Lolos QC', label: 'Lolos QC', color: '#389e0d' },
      { value: 'Servis Ulang', label: 'Servis Ulang', color: '#cf1322' },
    ],
  },
  total_biaya: {
    type: 'currency',
    label: 'Total Biaya Servis (Rp)',
    required: true,
    placeholder: 'Contoh: 1500000',
    feedback: 'Eksternal',
  },
  status_verifikasi: {
    type: 'selectWithTranslation',
    label: 'Status Verifikasi',
    defaultValue: 'Proses',
    options: [
      { value: 'Proses', label: 'Proses', color: '#0958d9' },
      { value: 'Selesai', label: 'Selesai & BAST', color: '#389e0d' },
    ],
  },
  nama_petugas: {
    type: 'string',
    label: 'Petugas Pencatat',
    disableForForm: true,
    disableForUpdate: true,
    nowrap: true,
  },
  dokumen: {
    type: 'string',
    label: 'Dokumen',
    disableForForm: true,
    disableForUpdate: true,
    disableForRead: true,
    customRender: (_, record) => {
      const id = record?.id_servis || record?._id;
      const isEksternal = record?.jenis_pemeliharaan === 'Eksternal';
      const isSelesai = record?.status_verifikasi === 'Selesai' || record?.status_qc === 'Lolos QC';
      if (!id) return <span style={{ color: '#94a3b8' }}>-</span>;
      if (!isEksternal && !isSelesai) {
        return <span style={{ color: '#94a3b8' }}>-</span>;
      }
      const label = isEksternal
        ? isSelesai
          ? 'Unduh BAST'
          : 'Unduh SPK'
        : 'Unduh BA QC';
      return (
        <Button
          size="small"
          icon={<FileTextOutlined />}
          onClick={() => window.open(buildDokumenPemeliharaanUrl(id), '_blank', 'noopener,noreferrer')}
        >
          {label}
        </Button>
      );
    },
  },
};

export default function PemeliharaanPage() {
  const currentAdmin = useSelector((state) => state?.auth?.current);
  const role = currentAdmin?.kode_role || currentAdmin?.role || '';
  const isSatker = role === 'satker';

  const scopedFields = {
    ...fields,
    jenis_pemeliharaan: { ...fields.jenis_pemeliharaan, disableForForm: isSatker },
    jenis_kerusakan: {
      ...fields.jenis_kerusakan,
      label: isSatker ? 'Keluhan / Laporan Kerusakan' : fields.jenis_kerusakan.label,
    },
    no_spk: { ...fields.no_spk, disableForForm: isSatker },
    vendor: { ...fields.vendor, disableForForm: isSatker },
    status_qc: { ...fields.status_qc, disableForForm: isSatker },
    total_biaya: { ...fields.total_biaya, disableForForm: isSatker },
    status_verifikasi: { ...fields.status_verifikasi, disableForForm: isSatker },
  };

  const config = {
    entity: 'pemeliharaan',
    PANEL_TITLE: 'Pemeliharaan & Uji QC',
    DATATABLE_TITLE: 'Pemeliharaan & Servis Aset',
    ADD_NEW_ENTITY: 'Buat Tiket Kerusakan',
    ENTITY_NAME: 'pemeliharaan',
    fields: scopedFields,
    disableEdit: isSatker,
    disableDelete: isSatker,
    searchConfig: {
      displayLabels: ['no_tiket', 'nama_perangkat', 'kode_bmn'],
      searchFields: 'no_tiket,kode_bmn,jenis_kerusakan,no_spk',
      placeholder: 'Cari Tiket, SPK, Kode BMN, atau Perangkat...',
    },
    deleteModalLabels: ['no_tiket'],
  };
  return (
    <CrudModule
      createForm={<DynamicForm fields={scopedFields} />}
      updateForm={<DynamicForm fields={scopedFields} isUpdateForm />}
      config={config}
    />
  );
}

