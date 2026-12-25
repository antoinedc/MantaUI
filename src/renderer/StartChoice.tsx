// StartChoice — the "+" screen's choice on a box that knows your projects (spec docs/superpowers/specs/2026-12-24-start-work-new-or-existing-project.md,
// design docs/screens/start-work/): your projects above today's ways to make a new one. It draws only; NewSessionScreen holds the state and does the work.

import type { ReactNode } from "react";
import { Check, Folder as FolderIcon, Loader2 } from "lucide-react";
import { Button } from "./Button";
import { ListRow } from "./ListRow";
import { ScrollFrame } from "./ScrollFrame";
import { Skeleton } from "./Skeleton";
import { StatusLogo } from "./work/StatusLogo";
import type { RailProject } from "./work/homeView";

export type ProjectsRead =
  | { state: "loading" }
  | { state: "failed"; retry: () => void }
  | { state: "ready"; projects: RailProject[] };

function Heading({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  return (
    <div className="px-[10px] pb-1 flex items-baseline flex-wrap gap-x-2 gap-y-[2px]">
      <h2 id={id} className="text-[13px] font-semibold text-text">{title}</h2>
      {children}
    </div>
  );
}

export function StartChoice({
  waiting,
  projects,
  chosen,
  busy,
  onPick,
  repoSentence,
  github,
  repoRows,
  footer,
}: {
  /** A message or files are waiting to be sent: the choice is a single one, and says what waits. */
  waiting: { text: string; files: number } | null;
  projects: ProjectsRead;
  /** The slug of the project chosen now, when you came back to change it. */
  chosen: string | null;
  /** The slug of the project the box is being asked about. */
  busy: string | null;
  onPick: (slug: string) => void;
  /** Beside "New project": how many repositories aren't projects yet, or why there is no list. */
  repoSentence: string;
  github: ReactNode;
  repoRows: ReactNode;
  footer: ReactNode;
}) {
  return (
    <ScrollFrame
      header={
        <>
          <div className="text-center space-y-1 mb-4">
            <h1 className="text-display font-bold tracking-tight text-text">What's up next?</h1>
            <p className="text-body text-text-faint">{waiting ? "Where should this go?" : "Pick a project, or start a new one."}</p>
          </div>
          {waiting && (
            <p data-testid="start-waiting" className="mb-[14px] flex justify-center items-center gap-2 text-[13px] text-text-muted min-w-0">
              {waiting.text && <q className="truncate min-w-0">{waiting.text}</q>}
              {waiting.files > 0 && (
                <span className="whitespace-nowrap text-text-faint">
                  {waiting.text ? "+ " : ""}
                  {waiting.files} file{waiting.files > 1 ? "s" : ""}
                </span>
              )}
            </p>
          )}
        </>
      }
      footer={footer}
      bodyClassName="wm-start-list [container-type:inline-size]"
    >
      <section aria-labelledby="start-yours">
        <Heading id="start-yours" title="Your projects" />
        {projects.state === "loading" ? (
          <div className="px-[10px] py-2 space-y-3">
            <span className="sr-only">Loading your projects</span>
            <Skeleton width={44} />
            <Skeleton width={58} />
          </div>
        ) : projects.state === "failed" ? (
          <div className="px-[10px] py-2 flex items-center gap-3 flex-wrap text-[13px]">
            <span role="alert" className="text-text-faint">Couldn’t load your projects</span>
            <Button tone="default" onClick={projects.retry}>Retry</Button>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-x-2 gap-y-[2px] [@container(min-width:520px)]:grid-cols-2">
            {projects.projects.map((p) => (
              <li key={p.slug} data-pick={p.slug} className="min-w-0">
                <ListRow
                  leading={
                    <span className="w-[18px] shrink-0 grid place-items-center text-text-faint">
                      {busy === p.slug ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <StatusLogo state={p.logo} still />}
                    </span>
                  }
                  name={p.name}
                  title={p.name}
                  current={chosen === p.slug}
                  busy={busy === p.slug}
                  onClick={() => onPick(p.slug)}
                  trailing={
                    chosen === p.slug ? (
                      <>
                        <Check size={14} aria-hidden="true" />
                        <span className="sr-only">chosen now</span>
                      </>
                    ) : undefined
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="start-new" className="mt-5">
        <Heading id="start-new" title="New project">
          <span className="text-meta text-text-faint">{repoSentence}</span>
          {github}
        </Heading>
        {repoRows}
      </section>
    </ScrollFrame>
  );
}

/** A repository while a message waits: one press says where the message goes. */
export function RepoPickRow({ name, secondary, age, onPick }: { name: string; secondary: string; age: string; onPick: () => void }) {
  return (
    <ListRow
      leading={<FolderIcon size={14} aria-hidden="true" className="shrink-0 text-text-faint" />}
      name={name}
      secondary={secondary}
      trailing={<span>{age}</span>}
      onClick={onPick}
    />
  );
}
