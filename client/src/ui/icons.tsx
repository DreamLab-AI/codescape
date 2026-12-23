/** Drawn here rather than typed: not every machine has a font with these signs. */
const PATHS = {
  rewind: 'M11 4 5 8l6 4zM6 4 0 8l6 4z',
  play: 'M4 2.5 13 8l-9 5.5z',
  pause: 'M4 3h3v10H4zM9 3h3v10H9z',
  mic: 'M8 10a2.5 2.5 0 0 0 2.5-2.5v-4a2.5 2.5 0 0 0-5 0v4A2.5 2.5 0 0 0 8 10zm4.3-2.7a.7.7 0 0 0-1.4 0 2.9 2.9 0 0 1-5.8 0 .7.7 0 0 0-1.4 0 4.3 4.3 0 0 0 3.6 4.2v1.6H5.6a.7.7 0 0 0 0 1.4h4.8a.7.7 0 0 0 0-1.4H8.7v-1.6a4.3 4.3 0 0 0 3.6-4.2z',
} as const;

export function Icon({ name, size = 14 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg className="cs-icon" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
