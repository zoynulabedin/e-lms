import { Fragment } from "react";

/**
 * An email address that wraps at its "@" when it has to, not in mid-word. A
 * very long name also wraps after its dots. `tight` lets a narrow column break
 * it anywhere rather than grow.
 */
export function Email({ address, tight }: { address?: string | null; tight?: boolean }) {
  if (!address) return null;
  const at = address.lastIndexOf("@");
  const name = address.slice(0, at);
  return (
    <span className={tight ? "[overflow-wrap:anywhere]" : "break-words"}>
      {(name.length > 24 ? name.split(/(?<=\.)/) : [name]).map((part, i) => <Fragment key={i}>{part}<wbr /></Fragment>)}
      {address.slice(at)}
    </span>
  );
}
