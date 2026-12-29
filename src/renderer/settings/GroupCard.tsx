// The settings group: a small heading over a hairline card whose children are its rows.

import { createContext, useContext, type ReactNode } from "react";

// A --card surface with a micro-caps group heading (BET-461 §4). The chrome
// (--card bg, --border edge, --r-lg radius, 12px v / 16px h padding) lives on
// the Card primitive; GroupCard keeps only its group title + the space-y gap
// between its entries (BET-531).
// The active section's name: it is the page's heading, so a group of the same name does not repeat it.
export const SectionLabelContext = createContext<string | undefined>(undefined);

export function GroupCard({ title, danger = false, children }: {
  title?: string;
  danger?: boolean;
  children: ReactNode;
}) {
  // A small heading over a hairline card whose children are rows.
  const sectionLabel = useContext(SectionLabelContext);
  return (
    <section className="wm-group">
      {title && title !== sectionLabel && <h2 className="wm-group-h">{title}</h2>}
      <div className={`wm-card${danger ? " wm-card-danger" : ""}`}>{children}</div>
    </section>
  );
}
