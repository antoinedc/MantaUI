// The list of what the user asked for, beside the project's conversation (docs/screens/asks/mockup.html). Under 780 px it is a bar with the counts that opens it.
import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { AskLine } from "../../shared/askTypes";
import { StatusLogo } from "../work/StatusLogo";
import { groupAsks, STATE_MARK, STATE_WORDS } from "./model";

export function AskList({ asks, openId, onOpen, onSeen }: {
  asks: AskLine[];
  openId: string | null;
  onOpen: (line: AskLine) => void;
  /** A finished line is on screen. */
  onSeen: (id: string) => void;
}) {
  const [more, setMore] = useState(false);
  const [show, setShow] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const { groups, earlier } = groupAsks(asks);
  useEffect(() => setShow(false), [openId]);

  const unseen = asks.filter((a) => a.state === "done" && !a.seen).map((a) => a.id).join(" ");
  const seenRef = useRef(onSeen);
  seenRef.current = onSeen;
  useEffect(() => {
    if (!unseen || !pane.current) return;
    const onScreen = new Set<string>();
    const report = () => {
      if (document.visibilityState === "visible") onScreen.forEach((id) => seenRef.current(id));
    };
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.askRow!;
        if (e.isIntersecting) onScreen.add(id);
        else onScreen.delete(id);
      }
      report();
    });
    for (const id of unseen.split(" ")) {
      const el = pane.current.querySelector(`[data-ask-row="${id}"]`);
      if (el) io.observe(el);
    }
    document.addEventListener("visibilitychange", report);
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", report);
    };
  }, [unseen]);

  const row = (a: AskLine) => (
    <button key={a.id} type="button" className="asks-row" data-ask-row={a.id} data-state={a.state} aria-current={openId === a.id || undefined} onClick={() => {
      setShow(false);
      onOpen(a);
    }}>
      <StatusLogo state={STATE_MARK[a.state]} label={STATE_WORDS[a.state]} />
      <span className="asks-title">{a.title}</span>
      <span className="asks-sub">{a.line}</span>
    </button>
  );
  const counts = groups.map((g) => (
    <span key={g.state} data-state={g.state}>{`${g.lines.length} ${g.count}`}</span>
  ));

  return (
    <>
      <div className="asks-bar" data-asks-region>
        <button type="button" className="asks-bar-btn" aria-expanded={show} onClick={() => setShow((s) => !s)}>
          {show ? "Close the list" : counts.length ? counts : "What you asked for"}
        </button>
      </div>
      <aside ref={pane} className="asks-pane" data-show={show || undefined} data-asks-region aria-label="What you asked for">
        <div className="asks-head">What you asked for</div>
        <div className="asks-scroll">
          {groups.map((g) => (
            <section key={g.state}>
              <h4>{g.heading}</h4>
              {g.lines.map(row)}
            </section>
          ))}
          {earlier.length > 0 && (
            <>
              <button type="button" className="asks-fold" aria-expanded={more} onClick={() => setMore((m) => !m)}>
                <ChevronRight size={14} aria-hidden />
                {`Done earlier · ${earlier.length}`}
              </button>
              {more && earlier.map(row)}
            </>
          )}
        </div>
      </aside>
    </>
  );
}
