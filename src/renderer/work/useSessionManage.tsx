// Close and rename of a project (its workspace) and of a chat or terminal window (UI build plan P11), with the actions and the box calls of the old sidebar: `sessions:close-preview` words the confirm,
// `sessions:close` does it (a window whose worktree has uncommitted changes comes back as a question: keep or remove it), `tmux:rename-session` and `tmux:rename-window` rename. The box does the
// closing, so a box without `sessions-close-1` says to update instead. Every outcome is shown: the list refreshes, a notice or a warning is a toast, a refusal is a toast with the box's words.

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { SessionClosePreview, SessionCloseResult } from "../../shared/types";
import { Button } from "../Button";
import { isUnknownChannelError } from "../chatUtils";
import { UPDATE_BOX_NOTE_TEXT } from "../components/UpdateBoxNote";
import { ConfirmModal } from "../ConfirmModal";
import { useBoxCapability } from "../hooks/useBoxCapabilities";
import { Modal } from "../Modal";
import { useStore } from "../store";

type CloseExpect = { opencodeSessionId: string | null; worktreePath: string | null };
type Dirty = Extract<SessionCloseResult, { needsConfirm: unknown }>["needsConfirm"];
type Closing =
  | { kind: "window"; project: string; index: number; name: string; expect: CloseExpect }
  | { kind: "project"; project: string }
  | { kind: "dirty"; project: string; index: number; name: string; expect: CloseExpect; ask: Dirty };
type Renaming = { kind: "project"; old: string } | { kind: "window"; project: string; index: number; old: string };

const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type SessionManage = {
  closeWindow: (project: string, index: number, name: string) => void;
  closeProject: (project: string) => void;
  renameWindow: (project: string, index: number, current: string) => void;
  renameProject: (project: string) => void;
  /** The confirm and rename dialogs: render once, anywhere. */
  dialogs: ReactNode;
};

export function useSessionManage(): SessionManage {
  const pushAppToast = useStore((s) => s.pushAppToast);
  const refresh = useStore((s) => s.refresh);
  const setActive = useStore((s) => s.setActive);
  const closeCapability = useBoxCapability("sessions-close-1");

  const [closing, setClosing] = useState<Closing | null>(null);
  const [copy, setCopy] = useState<SessionClosePreview | null>(null);
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const [name, setName] = useState("");

  const fail = (e: unknown) => pushAppToast({ tone: "error", message: isUnknownChannelError(errMessage(e)) ? UPDATE_BOX_NOTE_TEXT : errMessage(e) });

  const askClose = (c: Closing) => {
    if (closeCapability === false) {
      pushAppToast({ tone: "info", message: UPDATE_BOX_NOTE_TEXT });
      return;
    }
    setClosing(c);
  };
  const closeWindow: SessionManage["closeWindow"] = (project, index, label) => {
    const w = useStore.getState().projects.find((p) => p.tmuxSession === project)?.windows.find((x) => x.index === index);
    askClose({ kind: "window", project, index, name: label, expect: { opencodeSessionId: w?.opencodeSessionId ?? null, worktreePath: w?.worktreePath ?? null } });
  };
  const closeProject: SessionManage["closeProject"] = (project) => askClose({ kind: "project", project });

  // the box words the confirm (what will be closed, what is running, which worktrees go): the dialog says it is asking until the words arrive
  const confirmKey = closing && closing.kind !== "dirty" ? (closing.kind === "window" ? `w:${closing.project}:${closing.index}` : `p:${closing.project}`) : null;
  useEffect(() => {
    setCopy(null);
    if (!closing || closing.kind === "dirty") return;
    let cancelled = false;
    window.api
      .sessionsClosePreview({ project: closing.project, ...(closing.kind === "window" ? { windowIndex: closing.index } : {}) })
      .then((p) => !cancelled && setCopy(p))
      .catch((e) => {
        if (cancelled) return;
        setClosing(null);
        fail(e);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmKey]);

  const runClose = async (c: Closing, dirtyWorktree?: "remove" | "keep") => {
    setClosing(null);
    const index = c.kind === "project" ? undefined : c.index;
    const expect = c.kind === "project" ? undefined : c.expect;
    try {
      const res = await window.api.sessionsClose({
        project: c.project,
        ...(index != null ? { windowIndex: index } : {}),
        ...(dirtyWorktree ? { dirtyWorktree } : {}),
        ...(index != null && expect ? { expect } : {}),
      });
      if (res.ok === false && "needsConfirm" in res) {
        const w = c.kind === "project" ? null : c;
        setClosing({ kind: "dirty", project: c.project, index: index ?? 0, name: w?.name ?? "", expect: expect ?? { opencodeSessionId: null, worktreePath: null }, ask: res.needsConfirm });
        return;
      }
      if (res.ok === false) {
        pushAppToast({ tone: "error", message: res.error });
        return;
      }
      await refresh();
      if (res.notice) pushAppToast({ tone: "info", message: res.notice });
      for (const w of res.warnings) pushAppToast({ tone: "error", message: w });
    } catch (e) {
      fail(e);
    }
  };

  const renameWindow: SessionManage["renameWindow"] = (project, index, current) => {
    setRenaming({ kind: "window", project, index, old: current });
    setName(current);
  };
  const renameProject: SessionManage["renameProject"] = (project) => {
    setRenaming({ kind: "project", old: project });
    setName(project);
  };
  const commitRename = async (e: FormEvent) => {
    e.preventDefault();
    const target = renaming;
    if (!target) return;
    const newName = name.trim();
    setRenaming(null);
    if (!newName || newName === target.old) return;
    try {
      if (target.kind === "project") {
        const renamed = await window.api.tmuxRenameSession({ oldName: target.old, newName, returnName: true });
        // the box says the name it gave (tmux-safe); an older box answers a bare list
        const finalName = Array.isArray(renamed) ? newName : renamed.name;
        if (useStore.getState().activeProjectName === target.old) setActive(finalName);
      } else {
        await window.api.tmuxRenameWindow({ sessionName: target.project, windowIndex: target.index, newName });
      }
      await refresh();
    } catch (err) {
      fail(err);
    }
  };

  const dirty = closing?.kind === "dirty" ? closing : null;
  const dialogs = (
    <>
      <ConfirmModal
        open={closing != null && closing.kind !== "dirty"}
        title={copy?.title ?? "Checking…"}
        body={copy?.body ?? "Asking your server what closing this will do."}
        confirmLabel={copy?.confirmLabel ?? "Close"}
        confirmDisabled={copy == null}
        onConfirm={() => closing && void runClose(closing)}
        onCancel={() => setClosing(null)}
      />
      <Modal size="sm" open={dirty != null} onDismiss={() => setClosing(null)} label="Uncommitted changes in this worktree">
        <div className="space-y-4">
          <h3 className="text-title font-semibold">{dirty?.ask.title ?? ""}</h3>
          <div className="text-body text-text-faint break-all">{dirty?.ask.body ?? ""}</div>
          <div className="flex justify-end gap-2">
            <Button tone="ghost" onClick={() => setClosing(null)}>
              Cancel
            </Button>
            {/* the box force-removes only the path that was SHOWN */}
            <Button tone="default" onClick={() => dirty && void runClose({ ...dirty, expect: { ...dirty.expect, worktreePath: dirty.ask.path } }, "keep")}>
              {dirty?.ask.keepLabel ?? ""}
            </Button>
            <Button tone="danger" onClick={() => dirty && void runClose({ ...dirty, expect: { ...dirty.expect, worktreePath: dirty.ask.path } }, "remove")}>
              {dirty?.ask.removeLabel ?? ""}
            </Button>
          </div>
        </div>
      </Modal>
      <Modal size="sm" open={renaming != null} onDismiss={() => setRenaming(null)} label={renaming?.kind === "project" ? "Rename project" : "Rename"}>
        <form className="space-y-4" onSubmit={(e) => void commitRename(e)}>
          <h3 className="text-title font-semibold">{renaming?.kind === "project" ? "Rename project" : "Rename"}</h3>
          <input
            autoFocus
            aria-label="New name"
            className="w-full rounded-md border border-border bg-bg px-3 py-2 text-body focus:outline-none focus:border-accent"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button tone="ghost" onClick={() => setRenaming(null)}>
              Cancel
            </Button>
            <Button tone="primary" type="submit" disabled={!name.trim() || name.trim() === renaming?.old}>
              Rename
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );

  return { closeWindow, closeProject, renameWindow, renameProject, dialogs };
}
