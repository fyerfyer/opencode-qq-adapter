import { getPluginBridge } from "@rp/bridge";
import type { ReactNode } from "react";

export function CoreLink({
  to,
  children,
  className,
}: {
  to: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        void getPluginBridge().ui.navigate(to);
      }}
    >
      {children}
    </button>
  );
}
