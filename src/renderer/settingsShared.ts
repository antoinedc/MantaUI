import { useState } from "react";

/**
 * Shared settings logic used by both desktop Settings.tsx and mobile
 * MobileSettings.tsx (BET-409 — extracted to clear the duplication gate).
 * These hooks/functions are code-organization extractions, NOT Settings UI
 * restructuring (which is deferred to sub-issue 14).
 */

/**
 * Manages the skill-registry-URL list + the "add new URL" input. Shared by
 * desktop and mobile settings — identical state shape and add/remove logic.
 */
export function useRegistryUrls(initial: string[]) {
  const [registryUrls, setRegistryUrls] = useState<string[]>(initial);
  const [newRegistryUrl, setNewRegistryUrl] = useState("");

  const addRegistryUrl = () => {
    const url = newRegistryUrl.trim();
    if (!url || registryUrls.includes(url)) return;
    setRegistryUrls([...registryUrls, url]);
    setNewRegistryUrl("");
  };

  const removeRegistryUrl = (url: string) => {
    setRegistryUrls(registryUrls.filter((u) => u !== url));
  };

  return {
    registryUrls,
    setRegistryUrls,
    newRegistryUrl,
    setNewRegistryUrl,
    addRegistryUrl,
    removeRegistryUrl,
  };
}
