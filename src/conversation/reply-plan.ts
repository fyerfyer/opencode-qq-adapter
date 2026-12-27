/** Internal reply plan after plugin images have been resolved and validated. */
export interface ResolvedTextReplySegment {
  kind: "text";
  text: string;
  delayMs?: number;
}

export interface ResolvedImageReplySegment {
  kind: "image";
  /** base64:// payload ready for OneBot. */
  dataUri: string;
  caption?: string;
  bytes: number;
  mime: string;
  pluginId: string;
  sourcePath: string;
  delayMs?: number;
}

export type ResolvedReplySegment = ResolvedTextReplySegment | ResolvedImageReplySegment;

export interface ResolvedReplyPlan {
  segments: ResolvedReplySegment[];
  suppress?: boolean;
  replyText?: string | null;
  warnings?: string[];
}

/** Detailed outcome of the plugin formatReply hook chain (used by trace/logging). */
export interface ReplyFormatOutcome {
  plan: ResolvedReplyPlan | null;
  /** Plugin that produced the plan or failed the last attempt. */
  pluginId: string | null;
  warnings: string[];
  /** Last hook error when no plan could be produced. */
  error: string | null;
}
