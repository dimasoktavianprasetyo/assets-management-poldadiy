import { useState, useEffect } from 'react';
import { request } from '@/request';
import useFetch from '@/hooks/useFetch';
import { Select, Tag } from 'antd';
import { useNavigate } from 'react-router-dom';
import { generate as uniqueId } from 'shortid';
import color from '@/utils/color';
import useLanguage from '@/locale/useLanguage';

const SelectAsync = ({
  entity,
  displayLabels = ['name'],
  outputValue = '_id',
  redirectLabel = '',
  withRedirect = false,
  urlToRedirect = '/',
  placeholder = 'select',
  mode,
  value,
  onChange,
  filterOptionItem,
}) => {
  const translate = useLanguage();
  const [selectOptions, setOptions] = useState([]);
  const [currentValue, setCurrentValue] = useState(undefined);

  const navigate = useNavigate();

  const asyncList = () => {
    return request.list({ entity, options: { items: 500 } });
  };
  const { result, isLoading: fetchIsLoading, isSuccess } = useFetch(asyncList);
  useEffect(() => {
    isSuccess && setOptions(result);
  }, [isSuccess]);

  const labels = (optionField) => {
    return displayLabels.map((x) => optionField[x]).filter(Boolean).join(' - ');
  };
  useEffect(() => {
    if (value !== undefined && value !== null) {
      if (mode === 'multiple') {
        const arr = Array.isArray(value) ? value : [value];
        setCurrentValue(arr);
      } else {
        const val = value?.[outputValue] ?? value;
        setCurrentValue(val);
        onChange?.(val);
      }
    } else {
      setCurrentValue(undefined);
    }
  }, [value]);

  const handleSelectChange = (newValue) => {
    if (newValue === 'redirectURL') {
      navigate(urlToRedirect);
    } else if (mode === 'multiple') {
      setCurrentValue(newValue);
      onChange?.(newValue);
    } else {
      const val = newValue?.[outputValue] ?? newValue;
      setCurrentValue(newValue);
      onChange?.(val);
    }
  };

  const optionsList = () => {
    const list = [];

    // if (selectOptions.length === 0 && withRedirect) {
    //   const value = 'redirectURL';
    //   const label = `+ ${translate(redirectLabel)}`;
    //   list.push({ value, label });
    // }
    const filtered = filterOptionItem ? selectOptions.filter(filterOptionItem) : selectOptions;
    const countMap = {};
    if (mode === 'multiple') {
      filtered.forEach((opt) => {
        const keyVal = String(opt[outputValue] ?? opt);
        countMap[keyVal] = (countMap[keyVal] || 0) + 1;
      });
    }
    const seen = new Set();
    filtered.map((optionField) => {
      const value = optionField[outputValue] ?? optionField;
      if (mode === 'multiple') {
        const keyVal = String(value);
        if (seen.has(keyVal)) return;
        seen.add(keyVal);
      }
      const baseLabel = labels(optionField);
      const cnt = mode === 'multiple' ? countMap[String(value)] || 1 : 1;
      const label = cnt > 1 ? `${baseLabel} (${cnt} unit)` : baseLabel;
      const currentColor = optionField[outputValue]?.color ?? optionField?.color;
      const labelColor = color.find((x) => x.color === currentColor);
      list.push({ value, label, color: labelColor?.color });
    });

    return list;
  };

  return (
    <Select
      mode={mode}
      showSearch
      allowClear
      loading={fetchIsLoading}
      disabled={fetchIsLoading}
      value={currentValue}
      onChange={handleSelectChange}
      placeholder={placeholder}
      filterOption={(input, option) =>
        String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())
      }
    >
      {optionsList()?.map((option) => {
        return (
          <Select.Option key={`${uniqueId()}`} value={option.value} label={option.label}>
            {option.color ? (
              <Tag bordered={false} color={option.color}>
                {option.label}
              </Tag>
            ) : (
              option.label
            )}
          </Select.Option>
        );
      })}
      {withRedirect && (
        <Select.Option value={'redirectURL'}>{`+ ` + translate(redirectLabel)}</Select.Option>
      )}
    </Select>
  );
};

export default SelectAsync;
