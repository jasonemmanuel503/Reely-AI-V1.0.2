import React from 'react';

/**
 * Clean talking-avatar / speaking lips & face silhouette icon matching Lucide stroke weight.
 */
export const AvatarSpeakIcon: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.9}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {/* Avatar head profile */}
    <circle cx="9.5" cy="8.5" r="4.5" />
    <path d="M2.5 20.5a7 7 0 0 1 14 0" />
    {/* Expressive lips / speaking mouth cue */}
    <path d="M7.75 9.6c.55.55 1.15.8 1.75.8s1.2-.25 1.75-.8" />
    {/* Speech waves */}
    <path d="M17.2 6.5a4.5 4.5 0 0 1 0 5.5" />
    <path d="M19.8 4.2a7.5 7.5 0 0 1 0 10.1" />
  </svg>
);
