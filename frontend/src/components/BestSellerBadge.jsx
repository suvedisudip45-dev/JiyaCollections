const BestSellerBadge = () => (
  <span
    role="img"
    aria-label="Best seller"
    title="Best seller"
    className="inline-flex h-12 w-10 flex-shrink-0 drop-shadow-sm"
  >
    <svg
      viewBox="0 0 146 174"
      className="h-full w-full"
      aria-hidden="true"
      focusable="false"
      shapeRendering="geometricPrecision"
    >
      <path
        d="m40 94-24 64 30-12 15 27 22-53z"
        fill="#dc2626"
      />
      <path
        d="m106 94 24 64-30-12-15 27-22-53z"
        fill="#dc2626"
      />
      <circle cx="73" cy="66" r="57" fill="#dc2626" />
      <circle
        cx="73"
        cy="66"
        r="52"
        fill="none"
        stroke="white"
        strokeWidth="5"
      />
      <circle
        cx="73"
        cy="66"
        r="43"
        fill="none"
        stroke="white"
        strokeWidth="2"
      />
      <text
        x="73"
        y="59"
        fill="white"
        fontFamily="Arial, sans-serif"
        fontSize="21"
        fontWeight="700"
        letterSpacing="-.7"
        textAnchor="middle"
      >
        BEST
      </text>
      <text
        x="73"
        y="81"
        fill="white"
        fontFamily="Arial, sans-serif"
        fontSize="20"
        fontWeight="700"
        letterSpacing="-1"
        textAnchor="middle"
      >
        SELLER
      </text>
      <path
        d="m73 90 2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.8-5.4 2.8 1-6-4.4-4.3 6.1-.9z"
        fill="white"
      />
    </svg>
  </span>
);

export default BestSellerBadge;
