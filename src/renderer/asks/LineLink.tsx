// A line named in the main conversation: its state mark and current title. Pressing it opens the line.
import type { AskLine } from "../../shared/askTypes";
import { StatusLogo } from "../work/StatusLogo";
import { STATE_MARK, stateWords } from "./model";
import "./asks.css";

export function LineLink({ line, prefix, onOpen }: { line: AskLine; prefix?: "Following" | "Added to"; onOpen: (line: AskLine) => void }) {
  return (
    <button type="button" className="asks-ref wm-tone-chip" onClick={() => onOpen(line)}>
      <StatusLogo state={STATE_MARK[line.state]} label={stateWords(line)} />
      <span>
        {prefix && <i>{prefix} </i>}
        {line.title}
      </span>
    </button>
  );
}
