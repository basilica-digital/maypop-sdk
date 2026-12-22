declare module "maypop:baas/host@0.1.0" {
  export function call(op: Operation, args: string): string;
  export type Operation =
    | "caller"
    | "kv-get"
    | "kv-set"
    | "kv-delete"
    | "kv-query"
    | "kv-count"
    | "drive-write"
    | "drive-read"
    | "drive-list"
    | "drive-delete"
    | "drive-metadata"
    | "drive-url"
    | "members"
    | "ai-chat"
    | "ai-models"
    | "ai-decide"
    | "ai-image"
    | "ai-video"
    | "ai-audio"
    | "ai-transcribe"
    | "products"
    | "owned"
    | "emit"
    | "notify"
    | "subscribers"
    | "notify-subscribe"
    | "notify-unsubscribe"
    | "log";
}

declare module "maypop:baas/feed@0.1.0" {
  export function call(op: Operation, args: string): string;
  export type Operation = "post" | "remove";
}
