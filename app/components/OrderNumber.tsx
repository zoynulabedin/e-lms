/** An order reference on one line. Only a very long one wraps, so it can always be read in full. */
export function OrderNumber({ children }: { children: string }) {
  return <span className="inline-block w-max max-w-28 sm:max-w-32 min-[90rem]:max-w-44 align-top [overflow-wrap:anywhere]">{children}</span>;
}
