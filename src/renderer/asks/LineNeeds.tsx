// The questions held on a line's work items, in its conversation: Home's own cards (work/NeedsSection.tsx) over Home's own read, so an
// answer in either place settles the one question and the other follows with that read.
import { memo, useMemo } from "react";
import type { NeedsYou } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { isAnswerableWait } from "../agents/trackerView";
import { NeedsSection } from "../work/NeedsSection";

const noProject = () => null; // the line is in one project: the card needn't name it

export const LineNeeds = memo(function LineNeeds({ data, error, reload, held }: Pick<AgentsRead<NeedsYou>, "data" | "error" | "reload"> & {
  /** The line's work items with a waiting question (`AskLine.held`). */
  held: readonly string[] | undefined;
}) {
  const mine = useMemo<AgentsRead<NeedsYou>>(() => {
    const itemWaits = (data?.itemWaits ?? []).filter((w) => isAnswerableWait(w) && held?.includes(w.waitId!));
    return {
      data: { itemWaits, questions: [], chatQuestions: [], changes: [], reviews: [], count: itemWaits.length },
      // a failed read is only this conversation's news when a card of its own would be missing
      error: held?.length ? error : null,
      reload, refreshError: null, updatedAt: null, unsupported: false, loading: false,
    };
  }, [data, error, reload, held]);
  return <NeedsSection needs={mine} projectName={noProject} leadName="Manta" bare />;
});
