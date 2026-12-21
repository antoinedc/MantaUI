// The artifact list is derived on the box (`artifacts:list`, src/server/artifacts.mjs). The wire
// type lives in src/shared/artifactsTypes.ts; `Artifact` is the name the preview overlay and the
// inline media use for one item.
import type { ArtifactItem } from "../shared/artifactsTypes";

export type Artifact = ArtifactItem;
