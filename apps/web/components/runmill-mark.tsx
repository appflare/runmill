/** The logo mark, in the current text color. The source is docs/brand/mark.svg. */
export function RunmillMark({ className, size }: { className?: string; size?: number }) {
  return (
    <svg viewBox="0 0 64 64" fill="currentColor" aria-hidden="true" className={className} width={size} height={size}>
      <path d="M2.5 62V33A30.5 30.5 0 0 1 9.39 13.69C11.15 21.61 15.78 28.06 21.78 31.67A11.3 11.3 0 0 0 21.7 33V62ZM23.01 27.71C17.77 24.21 13.80 17.91 12.83 10.12A30.5 30.5 0 0 1 37.92 2.90C31.94 8.38 28.66 15.61 28.54 22.62A11.3 11.3 0 0 0 23.01 27.71Z" />
      <path
        fill="#ff5c00"
        d="M32.58 21.71C33.00 15.42 36.47 8.83 42.73 4.09A30.5 30.5 0 0 1 63.04 27.70L44.13 31.04A11.3 11.3 0 0 0 32.58 21.71Z"
      />
    </svg>
  );
}
