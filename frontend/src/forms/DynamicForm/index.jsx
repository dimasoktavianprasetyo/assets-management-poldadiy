import { useEffect, useState } from 'react';
import dayjs from 'dayjs';
import { AutoComplete, DatePicker, Input, Form, Select, InputNumber, Switch, Tag } from 'antd';
import { request } from '@/request';

import { CloseOutlined, CheckOutlined } from '@ant-design/icons';
import useLanguage from '@/locale/useLanguage';
import { useMoney, useDate } from '@/settings';
import AutoCompleteAsync from '@/components/AutoCompleteAsync';
import SelectAsync from '@/components/SelectAsync';
import { generate as uniqueId } from 'shortid';

import { countryList } from '@/utils/countryList';

function ComboAsync({ entity, displayLabels = [], outputValue = '_id', placeholder, value, onChange }) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    let active = true;
    request
      .listAll({ entity })
      .then((res) => {
        if (active && res?.success && Array.isArray(res?.result)) {
          setItems(res.result);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [entity]);

  const options = items.map((item) => {
    const val = item?.[outputValue] ?? '';
    const lbl = displayLabels.map((k) => item?.[k]).filter(Boolean).join(' - ') || val;
    return { value: String(val), label: lbl };
  });

  return (
    <AutoComplete
      value={value}
      onChange={onChange}
      options={options}
      placeholder={placeholder}
      allowClear
      filterOption={(input, opt) =>
        String(opt?.label || '').toLowerCase().includes(String(input || '').toLowerCase()) ||
        String(opt?.value || '').toLowerCase().includes(String(input || '').toLowerCase())
      }
    />
  );
}

export default function DynamicForm({ fields, isUpdateForm = false }) {
  const form = Form.useFormInstance();
  const feedbackKey = Object.keys(fields || {}).find((k) => fields[k]?.hasFeedback);
  const defaultFeedback = feedbackKey ? fields[feedbackKey]?.defaultValue : undefined;
  const [feedback, setFeedback] = useState(defaultFeedback);
  const watchedFeedback = Form.useWatch(feedbackKey || '__no_feedback__', form);
  const activeFeedback = feedbackKey ? (watchedFeedback ?? feedback) : undefined;

  return (
    <div>
      {Object.keys(fields).map((key) => {
        let field = fields[key];

        if (isUpdateForm ? !field.disableForUpdate : !field.disableForForm) {
          field.name = key;
          if (!field.label) field.label = key;
          const resolvedField =
            field.labelByFeedback && activeFeedback && field.labelByFeedback[activeFeedback]
              ? { ...field, label: field.labelByFeedback[activeFeedback] }
              : field;
          if (field.hasFeedback)
            return (
              <FormElement feedback={activeFeedback} setFeedback={setFeedback} key={key} field={resolvedField} />
            );
          else if (field.feedback) {
            if (activeFeedback == field.feedback) return <FormElement key={key} field={resolvedField} feedback={activeFeedback} />;
            return null;
          } else {
            return <FormElement key={key} field={resolvedField} feedback={activeFeedback} />;
          }
        }
      })}
    </div>
  );
}

function FormElement({ field, feedback, setFeedback }) {
  const translate = useLanguage();
  const money = useMoney();
  const { dateFormat } = useDate();

  const { TextArea } = Input;

  const SelectComponent = () => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        showSearch={field.showSearch}
        defaultValue={field.defaultValue}
        style={{
          width: '100%',
        }}
      >
        {(field.optionsByFeedback && feedback && field.optionsByFeedback[feedback]
          ? field.optionsByFeedback[feedback]
          : field.options
        )?.map((option) => {
          return (
            <Select.Option key={`${uniqueId()}`} value={option.value}>
              {option.label}
            </Select.Option>
          );
        })}
      </Select>
    </Form.Item>
  );

  const SelectWithTranslationComponent = () => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        defaultValue={field.defaultValue}
        onChange={(val) => {
          if (field.hasFeedback && setFeedback) setFeedback(val);
        }}
        style={{
          width: '100%',
        }}
      >
        {(field.optionsByFeedback && feedback && field.optionsByFeedback[feedback]
          ? field.optionsByFeedback[feedback]
          : field.options
        )?.map((option) => {
          return (
            <Select.Option key={`${uniqueId()}`} value={option.value}>
              <Tag bordered={false} color={option.color}>
                {translate(option.label)}
              </Tag>
            </Select.Option>
          );
        })}
      </Select>
    </Form.Item>
  );
  const SelectWithFeedbackComponent = ({ feedbackValue, lanchFeedback }) => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        onSelect={(value) => lanchFeedback(value)}
        value={feedbackValue}
        style={{
          width: '100%',
        }}
      >
        {field.options?.map((option) => (
          <Select.Option key={`${uniqueId()}`} value={option.value}>
            {translate(option.label)}
          </Select.Option>
        ))}
      </Select>
    </Form.Item>
  );
  const ColorComponent = () => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        showSearch
        defaultValue={field.defaultValue}
        filterOption={(input, option) =>
          (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
        }
        filterSort={(optionA, optionB) =>
          (optionA?.label ?? '').toLowerCase().startsWith((optionB?.label ?? '').toLowerCase())
        }
        style={{
          width: '100%',
        }}
      >
        {(field.optionsByFeedback && feedback && field.optionsByFeedback[feedback]
          ? field.optionsByFeedback[feedback]
          : field.options
        )?.map((option) => {
          return (
            <Select.Option key={`${uniqueId()}`} value={option.value} label={option.label}>
              <Tag bordered={false} color={option.color}>
                {option.label}
              </Tag>
            </Select.Option>
          );
        })}
      </Select>
    </Form.Item>
  );
  const TagComponent = () => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        defaultValue={field.defaultValue}
        onChange={(val) => {
          if (field.hasFeedback && setFeedback) setFeedback(val);
        }}
        style={{
          width: '100%',
        }}
      >
        {field.options?.map((option) => (
          <Select.Option key={`${uniqueId()}`} value={option.value}>
            <Tag bordered={false} color={option.color}>
              {translate(option.label)}
            </Tag>
          </Select.Option>
        ))}
      </Select>
    </Form.Item>
  );
  const ArrayComponent = () => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        mode={'multiple'}
        defaultValue={field.defaultValue}
        style={{
          width: '100%',
        }}
      >
        {field.options?.map((option) => (
          <Select.Option key={`${uniqueId()}`} value={option.value}>
            {option.label}
          </Select.Option>
        ))}
      </Select>
    </Form.Item>
  );
  const CountryComponent = () => (
    <Form.Item
      label={translate(field.label)}
      name={field.name}
      rules={[
        {
          required: field.required || false,
          type: filedType[field.type] ?? 'any',
        },
      ]}
    >
      <Select
        showSearch
        defaultValue={field.defaultValue}
        optionFilterProp="children"
        filterOption={(input, option) =>
          (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
        }
        filterSort={(optionA, optionB) =>
          (optionA?.label ?? '').toLowerCase().startsWith((optionB?.label ?? '').toLowerCase())
        }
        style={{
          width: '100%',
        }}
      >
        {countryList.map((language) => (
          <Select.Option
            key={language.value}
            value={language.value}
            label={translate(language.label)}
          >
            {language?.icon && language?.icon + ' '}
            {translate(language.label)}
          </Select.Option>
        ))}
      </Select>
    </Form.Item>
  );

  const SearchComponent = () => {
    return (
      <Form.Item
        label={translate(field.label)}
        name={field.name}
        rules={[
          {
            required: field.required || false,
            type: filedType[field.type] ?? 'any',
          },
          ...(field.type === 'currency'
            ? [
                {
                  validator: (_, value) => {
                    if (value === undefined || value === null || value === '') return Promise.resolve();
                    if (Number(value) <= 0) {
                      return Promise.reject(new Error('Nilai biaya harus lebih besar dari 0'));
                    }
                    return Promise.resolve();
                  },
                },
              ]
            : []),
        ]}
      >
        <AutoCompleteAsync
          entity={field.entity}
          displayLabels={field.displayLabels}
          searchFields={field.searchFields}
          outputValue={field.outputValue}
          withRedirect={field.withRedirect}
          urlToRedirect={field.urlToRedirect}
          redirectLabel={field.redirectLabel}
        ></AutoCompleteAsync>
      </Form.Item>
    );
  };

  const formItemComponent = {
    select: <SelectComponent />,
    selectWithTranslation: <SelectWithTranslationComponent />,
    selectWithFeedback: (
      <SelectWithFeedbackComponent lanchFeedback={setFeedback} feedbackValue={feedback} />
    ),
    color: <ColorComponent />,

    tag: <TagComponent />,
    array: <ArrayComponent />,
    country: <CountryComponent />,
    search: <SearchComponent />,
  };

  const compunedComponent = {
    string: (
      <Input
        autoComplete="off"
        maxLength={field.maxLength}
        defaultValue={field.defaultValue}
        placeholder={field.placeholder}
      />
    ),
    url: <Input addonBefore="http://" autoComplete="off" placeholder="www.example.com" />,
    textarea: <TextArea rows={4} placeholder={field.placeholder} />,
    email: <Input autoComplete="off" placeholder="email@example.com" />,
    number: <InputNumber style={{ width: '100%' }} placeholder={field.placeholder} />,
    phone: <Input style={{ width: '100%' }} placeholder="+1 123 456 789" />,
    boolean: (
      <Switch
        checkedChildren={<CheckOutlined />}
        unCheckedChildren={<CloseOutlined />}
        defaultValue={true}
      />
    ),
    date: (
      <DatePicker
        placeholder={field.placeholder || translate('select_date')}
        style={{ width: '100%' }}
        format={dateFormat}
      />
    ),
    async: (
      <SelectAsync
        entity={field.entity}
        displayLabels={field.displayLabels}
        outputValue={field.outputValue}
        loadDefault={field.loadDefault}
        mode={field.mode}
        placeholder={field.placeholder || translate('select')}
        withRedirect={field.withRedirect}
        urlToRedirect={field.urlToRedirect}
        redirectLabel={field.redirectLabel}
        filterOptionItem={field.filterOptionItem}
      ></SelectAsync>
    ),
    comboAsync: (
      <ComboAsync
        entity={field.entity}
        displayLabels={field.displayLabels}
        outputValue={field.outputValue}
        placeholder={field.placeholder || 'Pilih atau ketik manual...'}
      />
    ),

    currency: (
      <InputNumber
        className="moneyInput"
        controls={false}
        placeholder={field.placeholder || 'Contoh: 0'}
        addonAfter={money.currency_position === 'after' ? money.currency_symbol : undefined}
        addonBefore={money.currency_position === 'before' ? money.currency_symbol : undefined}
      />
    ),
  };

  const filedType = {
    string: 'string',
    textarea: 'string',
    number: 'number',
    phone: 'string',
    //boolean: 'boolean',
    // method: 'method',
    // regexp: 'regexp',
    // integer: 'integer',
    // float: 'float',
    // array: 'array',
    // object: 'object',
    // enum: 'enum',
    // date: 'date',
    url: 'url',
    website: 'url',
    email: 'email',
  };

  const customFormItem = formItemComponent[field.type];
  let renderComponent = compunedComponent[field.type];

  if (!renderComponent) {
    renderComponent = compunedComponent['string'];
  }

  if (customFormItem) return <>{customFormItem}</>;
  else {
    return (
      <Form.Item
        label={translate(field.label)}
        name={field.name}
        rules={[
          {
            required: field.required || false,
            type: filedType[field.type] ?? 'any',
          },
          ...(field.type === 'currency'
            ? [
                {
                  validator: (_, value) => {
                    if (value === undefined || value === null || value === '') return Promise.resolve();
                    if (Number(value) <= 0) {
                      return Promise.reject(new Error('Nilai biaya harus lebih besar dari 0'));
                    }
                    return Promise.resolve();
                  },
                },
              ]
            : []),
        ]}
        valuePropName={field.type === 'boolean' ? 'checked' : 'value'}
        {...(field.type === 'date'
          ? {
              getValueProps: (value) => {
                if (!value) return { value: undefined };
                const d = dayjs.isDayjs(value) ? value : dayjs(value);
                return { value: d.isValid() ? d : undefined };
              },
            }
          : {})}
      >
        {renderComponent}
      </Form.Item>
    );
  }
}
