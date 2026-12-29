// The list of what the user asked for, beside the project's conversation (docs/screens/asks/mockup.html). Under 780 px it is a bar with the counts that opens it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { AskLine } from "../../shared/askTypes";
import { StatusLogo } from "../work/StatusLogo";
import { groupAsks, lineText, STATE_MARK, stateWords } from "./model";

/** A group that folds, with how many lines it holds. It follows `openByDefault` until pressed. */
function ListFold({ label, openByDefault, children }: { label: string; openByDefault: boolean; children: ReactNode }) {
  const [pressed, setPressed] = useState<boolean | null>(null);
  const open = pressed ?? openByDefault;
  return (
    <>
      <h4>
        <button type="button" className="asks-fold" aria-expanded={open} onClick={() => setPressed(!open)}>
          {label}
          <ChevronRight size={12} aria-hidden />
        </button>
      </h4>
      {open && children}
    </>
  );
}

export function AskList({ asks, openId, onOpen, onSeen }: {
  asks: AskLine[];
  openId: string | null;
  onOpen: (line: AskLine) => void;
  /** A finished line is on screen. */
  onSeen: (id: string) => void;
}) {
  const [show, setShow] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const { groups, earlier } = groupAsks(asks);
  const running = groups.some((g) => g.state === "running");
  const waiting = groups.some((g) => g.state === "waiting");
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
      <StatusLogo state={STATE_MARK[a.state]} label={stateWords(a)} />
      <span className="asks-title">{a.title}</span>
      <span className="asks-sub">{lineText(a, Date.now())}</span>
    </button>
  );
  const counts = groups.filter((g) => !g.folded).map((g) => (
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
          {groups.map((g) =>
            g.folded ? (
              <ListFold key={g.state} label={`${g.heading} · ${g.lines.length}`} openByDefault={!running}>
                {g.lines.map(row)}
              </ListFold>
            ) : (
              <section key={g.state}>
                <h4>{g.heading}</h4>
                {g.lines.map(row)}
              </section>
            ),
          )}
          {earlier.length > 0 && <ListFold label={`Done earlier · ${earlier.length}`} openByDefault={!running && !waiting}>{earlier.map(row)}</ListFold>}
        </div>
      </aside>
    </>
  );
}
