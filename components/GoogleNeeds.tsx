import type { ComponentProps } from '@swell/apps-sdk/components';
import { APP_ID } from './lib/api';
import { choose, needHint, needNote, needRows, type NeedRow } from './lib/google-needs';
import type { AttributeOptions, OptionAttribute } from '../functions/lib/mapping/attributes';
import { Muted, Root, Stack } from './lib/ui';

export const config = { description: 'The variant options that hold the attributes Google reads for each variant', ui: true };

function NeedField(props: { row: NeedRow; readonly: boolean; onChoose: (optionId: string | null) => void }) {
  const { row } = props;
  if (row.kind !== 'option') {
    return (
      <Stack gap={4}>
        <swell-text type="strong">{row.label}</swell-text>
        <Muted>{needHint(row)}</Muted>
      </Stack>
    );
  }
  const note = needNote(row);
  return (
    <Stack gap={4}>
      <swell-select
        label={row.label}
        value={row.chosen ?? ''}
        disabled={props.readonly}
        invalid={note?.tone === 'bad'}
        error={note?.tone === 'bad' ? note.text : undefined}
        hint={note?.tone === 'muted' ? note.text : undefined}
        onchange={(e) => props.onChoose(e.target.value || null)}
      >
        <swell-select-option value="">Not sent</swell-select-option>
        {row.missing && row.chosen && <swell-select-option value={row.chosen}>Removed option</swell-select-option>}
        {row.options.map((option) => (
          <swell-select-option key={option.id} value={option.id}>
            {option.name}
          </swell-select-option>
        ))}
      </swell-select>
      {/* The kit's fields have no warning state */}
      {note?.tone === 'warn' && (
        <swell-status type="warning" appearance="plain" size="small">
          {note.text}
        </swell-status>
      )}
    </Stack>
  );
}

export default function GoogleNeeds(props: ComponentProps) {
  const value = (props.value ?? null) as AttributeOptions | null;
  const rows = needRows(props.context?.record, value, APP_ID);
  const readonly = Boolean(props.readonly);

  return (
    <Root>
      {rows.length === 0 ? (
        <Muted>This product has no variant options.</Muted>
      ) : (
        <Stack gap={12}>
          {rows.map((row) => (
            <NeedField
              key={row.attribute}
              row={row}
              readonly={readonly}
              onChoose={(optionId) => props.setValue(choose(value, row.attribute as OptionAttribute, optionId))}
            />
          ))}
        </Stack>
      )}
    </Root>
  );
}
