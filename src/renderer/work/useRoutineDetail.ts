// A routine's detail (`routines:get`) for the pages that show one: the schedule's page and its settings page. Read on mount and asked again on the box's `routines.updated` hint (no polling); a read that fails
// leaves what was there and says why in `error`. `setDetail` is for the settings page, which takes the box's answer to a save as the new detail instead of reading again.

import { useCallback, useEffect, useState } from "react";
import type { RoutineDetail } from "../../shared/routines";
import { errMessage, useAlive, useRoutinesRefetch } from "../routinesData";

export function useRoutineDetail(routineId: string) {
  const alive = useAlive();
  const [detail, setDetail] = useState<RoutineDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await window.api.routinesGet(routineId);
      if (!alive.current || !d) return;
      setDetail(d);
      setError(null);
    } catch (e) {
      if (alive.current) setError(errMessage(e));
    }
  }, [routineId, alive]);
  useEffect(() => {
    setDetail(null);
    void load();
  }, [load]);
  useRoutinesRefetch(() => void load(), null);
  return { detail, setDetail, error, load };
}
