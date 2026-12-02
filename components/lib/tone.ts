export type Tone = 'ok' | 'bad' | 'info' | 'neutral';

/** The attributes of a `<swell-badge>` in this tone: the kit has no info type, so info and neutral take the quiet palette. */
export const badge = (tone: Tone) => (tone === 'ok' ? { type: 'success' as const } : tone === 'bad' ? { type: 'danger' as const } : { variant: 'secondary' });

/** The attributes of a `<swell-status>` in this tone: info is a message without a type, neutral a quiet note. */
export const status = (tone: Tone) =>
  tone === 'ok' ? { type: 'success' as const } : tone === 'bad' ? { type: 'danger' as const } : tone === 'info' ? {} : { appearance: 'quiet' as const };
