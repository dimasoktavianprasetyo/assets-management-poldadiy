import { useMemo, useState } from 'react';
import { Select, Space, Typography } from 'antd';
import CrudModule from '@/modules/CrudModule/CrudModule';
import DynamicForm from '@/forms/DynamicForm';
import { fields } from './config';

const { Text } = Typography;

function computeBookValueForYear(nilaiPerolehan, masaManfaatThn, tglPerolehan, targetYear) {
  const acquisition = Number(nilaiPerolehan || 0);
  const usefulLife = Math.max(1, Number(masaManfaatThn || 5));
  const acqYear = tglPerolehan ? new Date(tglPerolehan).getFullYear() : targetYear;
  const elapsedYears = Math.max(0, targetYear - acqYear);
  const annualDep = Math.round(acquisition / usefulLife);
  const bookValue = Math.max(0, Math.round(acquisition - (acquisition / usefulLife) * elapsedYears));
  const accumulatedDep = Math.max(0, acquisition - bookValue);
  return { bookValue, annualDep, accumulatedDep };
}

export default function AsetTikPage() {
  const currentYear = new Date().getFullYear();
  const [tahunNilaiBuku, setTahunNilaiBuku] = useState(currentYear);

  const yearOptions = useMemo(() => {
    const years = [];
    for (let y = currentYear - 5; y <= currentYear + 5; y += 1) {
      years.push({ value: y, label: `Tahun ${y}` });
    }
    return years;
  }, [currentYear]);

  const dynamicFields = useMemo(
    () => ({
      ...fields,
      nilai_buku: {
        ...fields.nilai_buku,
        type: 'string',
        label: `Nilai Buku (${tahunNilaiBuku}) (Rp)`,
        customRender: (_, record) => {
          const { bookValue, annualDep, accumulatedDep } = computeBookValueForYear(
            record?.nilai_perolehan,
            record?.masa_manfaat_thn,
            record?.tgl_perolehan,
            tahunNilaiBuku
          );
          return (
            <div>
              <div style={{ fontWeight: 600 }}>Rp {bookValue.toLocaleString('id-ID')}</div>
              <Text type="secondary" style={{ fontSize: 11 }}>
                Susut: Rp {annualDep.toLocaleString('id-ID')}/thn | Akum: Rp{' '}
                {accumulatedDep.toLocaleString('id-ID')}
              </Text>
            </div>
          );
        },
      },
    }),
    [tahunNilaiBuku]
  );

  const config = {
    entity: 'aset',
    PANEL_TITLE: 'Inventaris Aset TIK',
    DATATABLE_TITLE: 'Daftar Aset TIK & Depresiasi Garis Lurus',
    ADD_NEW_ENTITY: 'Tambah Aset TIK',
    ENTITY_NAME: 'aset',
    fields: dynamicFields,
    searchConfig: {
      displayLabels: ['kode_bmn', 'nup', 'nama_perangkat', 'merk_tipe'],
      searchFields: 'kode_bmn,nup,no_seri,nama_perangkat,merk_tipe',
    },
    deleteModalLabels: ['kode_bmn', 'nama_perangkat'],
  };

  return (
    <>
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
        <Space>
          <Text type="secondary">Proyeksi Nilai Buku Tahun:</Text>
          <Select
            value={tahunNilaiBuku}
            onChange={setTahunNilaiBuku}
            options={yearOptions}
            style={{ width: 140 }}
          />
        </Space>
      </div>
      <CrudModule
        createForm={<DynamicForm fields={dynamicFields} />}
        updateForm={<DynamicForm fields={dynamicFields} isUpdateForm />}
        config={config}
      />
    </>
  );
}
