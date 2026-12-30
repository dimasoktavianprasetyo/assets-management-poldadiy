import { useEffect, useState } from 'react';
import { Button, Input, message, Modal, Popconfirm, Select, Space, Table, Tag } from 'antd';
import { CheckCircleFilled, DeleteOutlined, EyeOutlined, PlusOutlined } from '@ant-design/icons';
import { useDispatch } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import { crud } from '@/redux/crud/actions';
import { request } from '@/request';
import CrudModule from '@/modules/CrudModule/CrudModule';
import DynamicForm from '@/forms/DynamicForm';

const baseFields = {
  no_bar: {
    type: 'string',
    label: 'No. Berita Acara (BAR)',
    placeholder: 'Otomatis jika dikosongkan (BAR/TIK/...)',
  },
  periode: {
    type: 'select',
    label: 'Periode Stock Opname',
    required: true,
    defaultValue: 'Semester I',
    options: [
      { value: 'Semester I', label: 'Semester I' },
      { value: 'Semester II', label: 'Semester II' },
    ],
  },
  tahun: { type: 'number', label: 'Tahun', required: true, placeholder: 'Contoh: 2026' },
  satker: {
    type: 'async',
    label: 'Satuan Kerja',
    required: true,
    entity: 'satker',
    displayLabels: ['kode_satker', 'nama_satker'],
    outputValue: 'nama_satker',
    placeholder: 'Pilih Satuan Kerja dari database...',
    color: '#1d39c4',
  },
  status_rekon: {
    type: 'selectWithTranslation',
    label: 'Hasil Rekonsiliasi',
    required: true,
    defaultValue: 'Sesuai',
    options: [
      { value: 'Sesuai', label: 'Sesuai', color: '#389e0d' },
      { value: 'Selisih Lokasi', label: 'Selisih Lokasi', color: '#d48806' },
      { value: 'Selisih Kondisi', label: 'Selisih Kondisi', color: '#cf1322' },
    ],
    customRender: (val) => {
      if (val === 'Sesuai') {
        return (
          <Tag bordered={false} color="#1677ff" icon={<CheckCircleFilled />} style={{ margin: 0 }}>
            Sesuai &amp; Terverifikasi
          </Tag>
        );
      }
      const color = val === 'Selisih Lokasi' ? '#d48806' : '#cf1322';
      return (
        <Tag bordered={false} color={color} style={{ margin: 0 }}>
          {val || '-'}
        </Tag>
      );
    },
  },
  catatan: {
    type: 'textarea',
    label: 'Catatan Pemeriksaan',
    placeholder: 'Contoh: Seluruh perangkat sesuai data inventaris SIM-ASET...',
    disableForTable: true,
  },
};

export default function RekonsiliasiPage() {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [modalOpen, setModalOpen] = useState(false);
  const [selectedBar, setSelectedBar] = useState(null);
  const [detailRows, setDetailRows] = useState([]);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [asetOptions, setAsetOptions] = useState([]);
  const [lokasiOptions, setLokasiOptions] = useState([]);
  const [newAset, setNewAset] = useState(null);
  const [newLokasi, setNewLokasi] = useState(null);
  const [newKondisi, setNewKondisi] = useState('Baik');
  const [newKet, setNewKet] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    request.listAll({ entity: 'aset' }).then((res) => {
      if (res?.success && Array.isArray(res?.result)) {
        setAsetOptions(
          res.result.map((a) => ({
            value: a.id_aset,
            label: `${a.kode_bmn} (NUP ${a.nup || '-'}) - ${a.nama_perangkat}`,
          }))
        );
      }
    }).catch(() => {});
    request.listAll({ entity: 'lokasi' }).then((res) => {
      if (res?.success && Array.isArray(res?.result)) {
        setLokasiOptions(
          res.result.map((l) => ({
            value: l.id_lokasi,
            label: `${l.kode_ruangan ? `${l.kode_ruangan} - ` : ''}${l.nama_ruangan}`,
          }))
        );
      }
    }).catch(() => {});
  }, []);

  const fetchDetails = async (id) => {
    setLoadingDetail(true);
    try {
      const res = await request.get({ entity: `rekonsiliasi/${id}/detail` });
      setDetailRows(res?.success && Array.isArray(res?.result) ? res.result : []);
    } catch {
      setDetailRows([]);
    } finally {
      setLoadingDetail(false);
    }
  };

  const openDetailModal = async (record) => {
    const id = record?.id_rekon || record?._id;
    if (!id) return;
    setSelectedBar(record);
    setModalOpen(true);
    await fetchDetails(id);
  };

  const handleAddUnit = async () => {
    const id = selectedBar?.id_rekon || selectedBar?._id;
    if (!id || !newAset) {
      message.warning('Pilih aset terlebih dahulu.');
      return;
    }
    setSaving(true);
    try {
      const res = await request.post({
        entity: `rekonsiliasi/${id}/detail`,
        jsonData: {
          id_aset: newAset,
          id_lokasi_faktual: newLokasi,
          kondisi_faktual: newKondisi,
          keterangan: newKet,
        },
      });
      if (res?.success) {
        message.success('Unit ditambahkan ke BAR.');
        setNewAset(null);
        setNewLokasi(null);
        setNewKondisi('Baik');
        setNewKet('');
        await fetchDetails(id);
        dispatch(crud.list({ entity: 'rekonsiliasi' }));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteUnit = async (detailId) => {
    const id = selectedBar?.id_rekon || selectedBar?._id;
    const res = await request.delete({ entity: 'rekonsiliasi/detail', id: detailId });
    if (res?.success) {
      message.success('Unit dihapus dari BAR.');
      await fetchDetails(id);
      dispatch(crud.list({ entity: 'rekonsiliasi' }));
    }
  };

  const fields = {
    ...baseFields,
    rincian_unit: {
      type: 'string',
      label: 'Rincian Unit',
      disableForForm: true,
      disableForUpdate: true,
      disableForRead: true,
      customRender: (_, record) => {
        const total = Number(record?.total_unit || 0);
        const sesuai = Number(record?.jml_sesuai || 0);
        const selisih = Number(record?.jml_selisih || 0);
        return (
          <Space size={6} wrap>
            <Tag
              bordered={false}
              color={selisih > 0 ? '#d48806' : total > 0 ? '#1677ff' : '#595959'}
              style={{ margin: 0 }}
            >
              {total > 0 ? `${total} Unit (${sesuai} Sesuai • ${selisih} Selisih)` : '0 Unit'}
            </Tag>
            <Button
              size="small"
              icon={<EyeOutlined />}
              onClick={() => openDetailModal(record)}
            >
              Rincian Unit
            </Button>
          </Space>
        );
      },
    },
  };

  const config = {
    entity: 'rekonsiliasi',
    PANEL_TITLE: 'Rekonsiliasi BMN',
    DATATABLE_TITLE: 'Stock Opname & Berita Acara Rekonsiliasi (BAR)',
    ADD_NEW_ENTITY: 'Tambah Rekonsiliasi',
    ENTITY_NAME: 'rekonsiliasi',
    fields,
    searchConfig: { displayLabels: ['no_bar', 'satker'], searchFields: 'no_bar,satker' },
    deleteModalLabels: ['no_bar'],
  };

  const detailColumns = [
    { title: 'Kode BMN', dataIndex: 'kode_bmn', key: 'kode_bmn' },
    {
      title: 'Nama Perangkat',
      dataIndex: 'nama_perangkat',
      key: 'nama_perangkat',
      render: (val) => (
        <a
          onClick={() => {
            setModalOpen(false);
            navigate('/aset-tik');
          }}
        >
          {val || '-'}
        </a>
      ),
    },
    {
      title: 'Kondisi (Sis / Fak)',
      key: 'kondisi',
      render: (_, r) => `${r.kondisi_sistem || '-'} / ${r.kondisi_faktual || '-'}`,
    },
    { title: 'Lokasi Faktual', dataIndex: 'lokasi_faktual', key: 'lokasi_faktual' },
    {
      title: 'Status',
      dataIndex: 'status_item',
      key: 'status_item',
      render: (val) => (
        <Tag
          bordered={false}
          color={val === 'Sesuai' ? '#1677ff' : '#d48806'}
          icon={val === 'Sesuai' ? <CheckCircleFilled /> : undefined}
        >
          {val}
        </Tag>
      ),
    },
    { title: 'Keterangan', dataIndex: 'keterangan', key: 'keterangan', render: (v) => v || '-' },
    {
      title: '',
      key: 'aksi',
      width: 50,
      render: (_, r) => (
        <Popconfirm title="Hapus unit ini dari BAR?" onConfirm={() => handleDeleteUnit(r.id_detail_rekon)}>
          <Button type="text" danger size="small" icon={<DeleteOutlined />} />
        </Popconfirm>
      ),
    },
  ];

  return (
    <>
      <CrudModule
        createForm={<DynamicForm fields={fields} />}
        updateForm={<DynamicForm fields={fields} isUpdateForm />}
        config={config}
      />
      <Modal
        title={`Rincian Unit Rekonsiliasi — ${selectedBar?.no_bar || ''}`}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        footer={[
          <Button key="close" onClick={() => setModalOpen(false)}>
            Tutup
          </Button>,
        ]}
        width={920}
      >
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <Select
            showSearch
            allowClear
            placeholder="Pilih aset TIK..."
            value={newAset}
            onChange={setNewAset}
            options={asetOptions}
            filterOption={(input, opt) =>
              String(opt?.label || '').toLowerCase().includes(String(input || '').toLowerCase())
            }
            style={{ flex: 2, minWidth: 240 }}
          />
          <Select
            allowClear
            placeholder="Lokasi faktual..."
            value={newLokasi}
            onChange={setNewLokasi}
            options={lokasiOptions}
            style={{ flex: 1, minWidth: 160 }}
          />
          <Select
            value={newKondisi}
            onChange={setNewKondisi}
            options={[
              { value: 'Baik', label: 'Baik' },
              { value: 'RR', label: 'RR' },
              { value: 'RB', label: 'RB' },
            ]}
            style={{ width: 90 }}
          />
          <Input
            placeholder="Keterangan..."
            value={newKet}
            onChange={(e) => setNewKet(e.target.value)}
            style={{ flex: 1, minWidth: 130 }}
          />
          <Button type="primary" icon={<PlusOutlined />} loading={saving} onClick={handleAddUnit}>
            Tambah Unit
          </Button>
        </div>
        <Table
          size="small"
          rowKey="id_detail_rekon"
          loading={loadingDetail}
          dataSource={detailRows}
          columns={detailColumns}
          pagination={{ pageSize: 8 }}
          locale={{ emptyText: 'Belum ada rincian unit pada BAR ini. Pilih aset di atas untuk menambahkan.' }}
        />
      </Modal>
    </>
  );
}
