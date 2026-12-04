export interface EmbeddedAsset {
  mime: string;
  base64: string;
}

export const EMBEDDED_ASSETS: Record<string, EmbeddedAsset> = {};
