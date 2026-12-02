import type { ComponentProps } from '@swell/apps-sdk/components';
import { useEffect, useRef, useState } from 'preact/hooks';
import { callRoute } from './lib/api';
import { checkThenActivate, type Phase, type StatusView } from './lib/connect-flow';
import { COUNTRIES } from './lib/countries';
import { keyStepView, NO_KEY, offerKey, replaceKey, type KeyState } from './lib/key-step';
import { type CheckResult as Check, stepStates } from './lib/steps';
import { badge } from './lib/tone';
import { click, ExternalLink, Muted, Root, Stack, Step } from './lib/ui';

export const config = { description: 'Connect the store to Google Merchant Center with a service account key', ui: true };

/** The kit has no file drop zone, fact list or two-column form: these are the only styles of their own. */
const CSS = `
.gmc-grid { display: grid; grid-template-columns: 1fr; gap: 12px; align-items: start; }
.gmc-grid > .full { grid-column: 1 / -1; }
@container (min-width: 560px) { .gmc-grid { grid-template-columns: 1fr 1fr; } }
.gmc-drop { position: relative; display: flex; align-items: center; justify-content: center; text-align: center; padding: 20px 16px; cursor: pointer;
  border: 2px dashed var(--swell-field-color-border); border-radius: var(--swell-border-radius); color: var(--swell-color-muted); }
.gmc-drop:hover, .gmc-drop.over { border-color: var(--swell-color-accent); }
.gmc-drop:focus-within { outline: var(--swell-focus-width) solid var(--swell-focus-color); outline-offset: var(--swell-focus-offset); }
.gmc-drop input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; clip-path: inset(50%); }
.gmc-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 0; }
.gmc-facts dt { color: var(--swell-color-muted); }
.gmc-facts dd { margin: 0; min-width: 0; }
.gmc-ellip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const countryName = (code: string) => COUNTRIES.find(([c]) => c === code)?.[1] ?? code;

export default function GoogleConnect(props: ComponentProps) {
  const [view, setView] = useState<StatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Phase | null>(null);
  const [key, setKey] = useState<KeyState>(NO_KEY);
  const [draft, setDraft] = useState('');
  const [merchantId, setMerchantId] = useState('');
  const [country, setCountry] = useState('US');
  const [linkTemplate, setLinkTemplate] = useState('');
  const [checks, setChecks] = useState<Check[]>([]);
  const [allOk, setAllOk] = useState(false);
  const [dragging, setDragging] = useState(false);
  const emailField = useRef<HTMLElement | null>(null);

  function load() {
    setError(null);
    callRoute<StatusView>(props.fetch, 'connection')
      .then((next) => {
        setView(next);
        setMerchantId(next.connection.merchant_id ?? '');
        setCountry(next.market?.country ?? 'US');
        setLinkTemplate(next.market?.link_template ?? next.defaults.link_template);
      })
      .catch((e) => setError(messageOf(e)));
  }

  useEffect(load, [props.fetch]);

  const email = key.email ?? view?.connection.client_email;

  async function connect() {
    setError(null);
    try {
      const next = await checkThenActivate(
        (body) => callRoute(props.fetch, 'connection', body),
        { key: key.text || undefined, merchant_id: merchantId.trim(), country, link_template: linkTemplate.trim() },
        {
          phase: setBusy,
          checked: (answer) => {
            setChecks(answer.report.checks);
            setAllOk(answer.report.ok);
            setView((current) => current && { ...current, connection: answer.connection });
            if (answer.report.ok) setKey(NO_KEY);
          },
        },
      );
      if (next) setView(next);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(null);
    }
  }

  async function copyEmail() {
    try {
      await navigator.clipboard.writeText(email ?? '');
    } catch {
      // The admin's iframe may not allow the clipboard: select the text instead.
      emailField.current?.querySelector('input')?.select();
    }
  }

  async function readKeyFile(file: File | undefined) {
    if (!file) return;
    try {
      const text = await file.text();
      setKey((current) => offerKey(current, text));
    } catch (e) {
      setError(messageOf(e));
    }
  }

  function pasteKey(text: string) {
    const next = offerKey(key, text);
    setKey(next);
    // A key that arrived leaves the box empty for the next one.
    setDraft(next.email && next.text === text ? '' : text);
  }

  async function chooseFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    await readKeyFile(input.files?.[0]);
    input.value = '';
  }

  function dropFile(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    readKeyFile(event.dataTransfer?.files?.[0]);
  }

  if (!view) {
    return (
      <Root>
        {error ? (
          <>
            <swell-status type="danger">{error}</swell-status>
            <div>
              <swell-button {...click(load)}>Retry</swell-button>
            </div>
          </>
        ) : (
          <Muted role="status">Loading…</Muted>
        )}
      </Root>
    );
  }

  const status = view.connection.status;
  const connected = status === 'connected';
  const market = view.market;
  const changingCountry = connected && market !== null && country !== market.country;
  const failedCheck = checks.some((check) => !check.ok);
  const states = stepStates(checks, allOk);
  const keyView = keyStepView(key, view.connection.has_key);
  const replaceLink = keyView.replace && (
    <swell-link appearance="plain" {...click(() => setKey(replaceKey))}>
      {keyView.replace}
    </swell-link>
  );

  const guide = (
    <Stack gap={12}>
      <Step number={1} title="Google Cloud project" {...states.project}>
        <Muted>Create a project and enable the Merchant API in it.</Muted>
        <div class="gmc-row">
          <ExternalLink href="https://console.cloud.google.com/projectcreate">Create project</ExternalLink>
          <ExternalLink href="https://console.cloud.google.com/apis/library/merchantapi.googleapis.com">Enable Merchant API</ExternalLink>
        </div>
      </Step>

      <Step number={2} title="Service account key" {...states.key}>
        <Muted>Create a service account and add a JSON key under Keys.</Muted>
        <div class="gmc-row">
          <ExternalLink href="https://console.cloud.google.com/iam-admin/serviceaccounts">Service accounts</ExternalLink>
        </div>
        {keyView.chip && (
          <div class="gmc-row">
            <swell-badge type="success">{keyView.chip}</swell-badge>
            {replaceLink}
            <swell-link appearance="plain" variant="destructive" {...click(() => setKey(NO_KEY))}>
              Remove
            </swell-link>
          </div>
        )}
        {keyView.stored && (
          <div class="gmc-row">
            <Muted>A key is stored.</Muted>
            {replaceLink}
          </div>
        )}
        {keyView.inputs && (
          <>
            <label
              class={dragging ? 'gmc-drop over' : 'gmc-drop'}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={dropFile}
            >
              <input type="file" accept="application/json,.json" onChange={chooseFile} />
              Drop the JSON key here, or click to choose a file
            </label>
            <swell-disclosure toggle>
              <swell-link slot="trigger" appearance="plain">
                Paste the key instead
              </swell-link>
              <div style={{ paddingTop: 8 }}>
                <swell-textarea
                  label="Service account key (JSON)"
                  rows={3}
                  value={draft}
                  placeholder='{"type": "service_account", …}'
                  oninput={(event) => pasteKey(event.target.value)}
                />
              </div>
            </swell-disclosure>
          </>
        )}
        {key.error && <swell-status type="danger">{key.error}</swell-status>}
      </Step>

      <Step number={3} title="Merchant Center access" {...states.access}>
        <Muted>
          Verify and claim your website (Settings → Business info → Website), then add the service account in Settings → People and access with Admin access.
        </Muted>
        <Muted>Set up shipping in Products & store → Shipping and returns; without it Google disapproves every product.</Muted>
        <div class="gmc-row">
          <ExternalLink href="https://merchants.google.com/">Merchant Center</ExternalLink>
        </div>
        {email && (
          <swell-input
            ref={(element: HTMLElement | null) => {
              emailField.current = element;
            }}
            label="Service account email"
            readonly
            value={email}
          >
            <swell-button slot="end" size="xsmall" variant="secondary" {...click(copyEmail)}>
              Copy
            </swell-button>
          </swell-input>
        )}
      </Step>
    </Stack>
  );

  const connectStep = (
    <Step number={connected ? undefined : 4} title={connected ? 'Connection settings' : 'Connect'} {...states.connect}>
      <div class="gmc-grid">
        <swell-input label="Merchant Center account ID" inputmode="numeric" value={merchantId} oninput={(event) => setMerchantId(event.target.value)} />
        <Stack gap={8}>
          <swell-select label="Country you sell to" value={country} onchange={(event) => setCountry(event.target.value)}>
            {COUNTRIES.map(([code, name]) => (
              <swell-select-option key={code} value={code}>
                {name}
              </swell-select-option>
            ))}
          </swell-select>
          {changingCountry && (
            <swell-status type="warning">
              Your products listed for {countryName(market.country)} will be removed from Google and sent again for {countryName(country)}.
            </swell-status>
          )}
        </Stack>
        <div class="full">
          <swell-input
            label="Product link"
            hint="Where shoppers land from Google. Use {slug} or {product_id}; {variant_id} opens the variant."
            value={linkTemplate}
            oninput={(event) => setLinkTemplate(event.target.value)}
          />
        </div>
      </div>
      {error && <swell-status type="danger">{error}</swell-status>}
      <div>
        <swell-button loading={busy !== null} {...click(connect)}>
          {busy === 'checking'
            ? 'Checking…'
            : busy === 'activating'
              ? 'Starting sync…'
              : status === 'disconnected'
                ? 'Connect'
                : changingCountry
                  ? 'Change country'
                  : 'Check again'}
        </swell-button>
      </div>
    </Step>
  );

  const attention = status === 'broken' || (failedCheck && !allOk);

  return (
    <Root>
      <style>{CSS}</style>
      <swell-card>
        <Stack gap={12}>
          <div>
            <swell-badge {...badge(attention ? 'bad' : connected ? 'ok' : 'neutral')}>{attention ? 'Needs attention' : connected ? 'Connected' : 'Not connected'}</swell-badge>
          </div>
          {status === 'broken' && (
            <swell-status type="danger">
              Google stopped accepting the connection{view.connection.last_error ? `: ${view.connection.last_error}` : ''}. Fix it and press Check again, or add a new key.
            </swell-status>
          )}
          {status !== 'broken' && view.connection.last_error && (
            <swell-status type="danger" appearance="plain">
              {view.connection.last_error}
            </swell-status>
          )}
          {connected && (
            <dl class="gmc-facts">
              <dt>Account ID</dt>
              <dd>{view.connection.merchant_id}</dd>
              <dt>Service account</dt>
              <dd class="gmc-ellip" title={view.connection.client_email ?? undefined}>
                {view.connection.client_email}
              </dd>
              {market && (
                <>
                  <dt>Country</dt>
                  <dd>
                    {countryName(market.country)} ({market.language}, {market.currency})
                  </dd>
                  <dt>Product link</dt>
                  <dd class="gmc-ellip" title={market.link_template}>
                    {market.link_template}
                  </dd>
                </>
              )}
            </dl>
          )}
        </Stack>
      </swell-card>

      {connected ? (
        <>
          <swell-disclosure toggle open={failedCheck}>
            <swell-link slot="trigger" appearance="plain">
              Setup guide
            </swell-link>
            <div style={{ paddingTop: 12 }}>{guide}</div>
          </swell-disclosure>
          {connectStep}
        </>
      ) : (
        <>
          {guide}
          {connectStep}
        </>
      )}
    </Root>
  );
}
