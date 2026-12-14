// A topic's status dot: the sidebar's own dot (SessionDot) — blue ringed and pulsing while something runs, red while it waits on you,
// plain while it is open, green once done. One place maps a topic status to it, so chips, cards and the All topics rows agree.

import type { TopicStatus } from "../../shared/topicsWire";
import { SessionDot, type SessionStatus } from "../SessionRow";

const DOT: Record<TopicStatus, SessionStatus> = { waiting: "att", inProgress: "run", open: "default", done: "ok" };
const TITLE: Record<TopicStatus, string> = { waiting: "Waiting on you", inProgress: "In progress", open: "Open", done: "Done" };

export function TopicDot({ status }: { status: TopicStatus }) {
  return <SessionDot status={DOT[status]} title={TITLE[status]} />;
}
