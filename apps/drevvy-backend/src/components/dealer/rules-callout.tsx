'use client';

import { useEffect, useId, useRef, useState } from 'react';

import {
  DEALER_RULES_BULLETS,
  DEALER_RULES_LINE,
  DEALER_RULES_TITLE,
} from '@/lib/dealer/rules-callout';

export function RulesCallout({ fixtureLabel }: { fixtureLabel?: string }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    popoverRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    }
    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (buttonRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  return (
    <div className="note rules-callout">
      <p className="rules-line">
        <span className="rules-line-text">{DEALER_RULES_LINE}</span>
        <button
          ref={buttonRef}
          type="button"
          className="rules-info"
          aria-label={DEALER_RULES_TITLE}
          aria-expanded={open}
          aria-controls={popoverId}
          onClick={() => setOpen(value => !value)}
        >
          <span aria-hidden="true">i</span>
        </button>
      </p>
      {open ? (
        <div
          ref={popoverRef}
          id={popoverId}
          role="dialog"
          tabIndex={-1}
          aria-labelledby={titleId}
          className="rules-pop"
        >
          <p id={titleId} className="rules-pop-title">{DEALER_RULES_TITLE}</p>
          <ul>
            {DEALER_RULES_BULLETS.map(bullet => (
              <li key={bullet}>{bullet}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {fixtureLabel ? <p className="rules-fixture">{fixtureLabel}.</p> : null}
    </div>
  );
}
