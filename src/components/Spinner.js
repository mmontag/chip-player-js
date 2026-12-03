import React, { memo } from 'react';

export default memo(Spinner);

function Spinner({ className = '' }) {
  return (
    <span className={`Spinner ${className}`.trim()} aria-hidden="true">
      <span className="Spinner-frames">
        <span>/</span>
        <span>-</span>
        <span>\</span>
        <span>|</span>
      </span>
    </span>
  );
}
