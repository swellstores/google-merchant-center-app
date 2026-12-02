import type { ComponentProps } from '@swell/apps-sdk/components';
import { useEffect, useRef, useState } from 'preact/hooks';
import { APP_ID, callRoute } from './lib/api';
import { issueKey } from './lib/dashboard';
import { hideChange, issueSeverity, statusPanelModel, type OfferIssue, type ProductStatusView, type StatusIssue } from './lib/status-view';
import { badge } from './lib/tone';
import { click, ExternalLink, Muted, Root, Stack } from './lib/ui';

export const config = { description: 'The live Google Merchant Center status of a product', ui: true };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const BORDERS = { bad: 'var(--swell-color-danger)', info: 'var(--swell-color-accent)', ok: 'var(--swell-color-success)', neutral: 'var(--swell-color-muted)' };

function OfferIssues({ issues }: { issues: OfferIssue[] }) {
  return (
    <Stack as="ul" gap={12}>
      {issues.map((issue) => (
        <li key={issueKey(issue)} style={{ borderLeft: `3px solid ${BORDERS[issue.tone]}`, paddingLeft: 12 }}>
          <Stack gap={4}>
            <swell-text type="strong">{issue.description}</swell-text>
            {issue.detail && <Muted>{issue.detail}</Muted>}
            {issue.documentation && <ExternalLink href={issue.documentation}>Google help</ExternalLink>}
          </Stack>
        </li>
      ))}
    </Stack>
  );
}

function Issues({ issues }: { issues: StatusIssue[] }) {
  return (
    <Stack as="ul" gap={16} divided>
      {issues.map((issue) => {
        const severity = issueSeverity(issue.severity);
        return (
          <li key={issueKey(issue)}>
            <Stack gap={4}>
              <div class="gmc-row">
                <swell-badge {...badge(severity.tone)}>{severity.label}</swell-badge>
                <swell-text type="strong">{issue.description}</swell-text>
              </div>
              {issue.detail && <Muted>{issue.detail}</Muted>}
              {issue.documentation && <ExternalLink href={issue.documentation}>Google help</ExternalLink>}
            </Stack>
          </li>
        );
      })}
    </Stack>
  );
}

export default function GoogleStatus(props: ComponentProps) {
  const record = props.context?.record as { id?: string; $app?: Record<string, { excluded?: boolean } | undefined> } | undefined;
  const id = record?.id;
  const [view, setView] = useState<ProductStatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fetchRef = useRef(props.fetch);
  fetchRef.current = props.fetch;

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setView(null);
    setError(null);
    callRoute<ProductStatusView>(fetchRef.current, `product?id=${encodeURIComponent(id)}`)
      .then((next) => !cancelled && setView(next))
      .catch((e) => !cancelled && setError(messageOf(e)));
    return () => {
      cancelled = true;
    };
  }, [id, attempt]);

  if (!id) {
    return (
      <Root>
        <Muted>Save the product to send it to Google.</Muted>
      </Root>
    );
  }

  if (!view) {
    return (
      <Root>
        {error ? (
          <>
            <swell-status type="danger">{error}</swell-status>
            <div>
              <swell-link {...click(() => setAttempt((n) => n + 1))}>Try again</swell-link>
            </div>
          </>
        ) : (
          <Muted role="status">Checking Google…</Muted>
        )}
      </Root>
    );
  }

  const change = hideChange(view, record?.$app?.[APP_ID]?.excluded === true);
  if (change) {
    return (
      <Root>
        <Muted role="status">{change}</Muted>
      </Root>
    );
  }

  const model = statusPanelModel(view, Date.now());
  const hasDetails = model.markets.length > 0 || model.issues.length > 0;

  // No card: it sits beside the preview in a row, and two frames cannot match each other's height
  return (
    <Root>
      <Stack gap={8}>
        <div class="gmc-row">
          <swell-badge {...badge(model.headline.tone)}>{model.headline.text}</swell-badge>
          {model.checked && <Muted>{model.checked}</Muted>}
        </div>
        {model.summaries.length > 0 && (
          <Stack as="ul" gap={4}>
            {model.summaries.map((summary) => (
              <li key={summary.heading}>
                {summary.heading} — <swell-badge {...badge(summary.tone)}>{summary.text}</swell-badge>
              </li>
            ))}
          </Stack>
        )}
        {model.accountNote && (
          <swell-status type="warning" appearance="plain">
            {model.accountNote}
          </swell-status>
        )}
        {model.hidden && <Muted>{model.hidden}</Muted>}
      </Stack>
      {model.refusal && <swell-status type="danger">{model.refusal}</swell-status>}
      {model.note && <Muted>{model.note}</Muted>}
      {hasDetails && (
        <swell-disclosure toggle>
          <swell-link slot="trigger" appearance="plain">
            Details
          </swell-link>
          <div style={{ paddingTop: 12 }}>
            <Stack gap={16}>
              {model.markets.map((group) => (
                <Stack key={group.market} gap={8}>
                  <swell-text type="strong">{group.heading}</swell-text>
                  <Stack as="ul" gap={16} divided>
                    {group.offers.map((offer, i) => (
                      <li key={i}>
                        <Stack gap={8}>
                          <div class="gmc-row">
                            <swell-badge {...badge(offer.tone)}>{offer.text}</swell-badge>
                            <swell-text>{offer.title}</swell-text>
                          </div>
                          {offer.issues.length > 0 && <OfferIssues issues={offer.issues} />}
                        </Stack>
                      </li>
                    ))}
                  </Stack>
                </Stack>
              ))}
              {model.issues.length > 0 && <Issues issues={model.issues} />}
            </Stack>
          </div>
        </swell-disclosure>
      )}
      {model.lastSent && <Muted>{model.lastSent}</Muted>}
    </Root>
  );
}
