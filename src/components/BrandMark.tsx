interface BrandMarkProps {
  className?: string;
  variant?: 'light' | 'dark';
}

/**
 * Лаконичный геометрический знак по мотивам сечения стальной трубы
 * (корпоративная визуальная система ОАО «Уралтрубпром»).
 */
export function BrandMark({
  className = 'h-7 w-7',
  variant = 'light',
}: BrandMarkProps) {
  const outerStroke = variant === 'dark' ? '#38bdf8' : '#0052a5';
  const innerStroke = variant === 'dark' ? '#e2e8f0' : '#0f1e33';
  const accentFill = variant === 'dark' ? '#0077c8' : '#0052a5';

  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <circle cx="16" cy="16" r="13" stroke={outerStroke} strokeWidth="3.5" />
      <circle cx="16" cy="16" r="6.5" stroke={innerStroke} strokeWidth="2.5" />
      <rect x="24" y="14.25" width="6.5" height="3.5" fill={accentFill} />
    </svg>
  );
}
