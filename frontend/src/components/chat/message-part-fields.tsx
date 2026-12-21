export function EmptyPart({ children }: { children: string }) {
  return (
    <div className="message-part-empty" role="status">
      {children}
    </div>
  );
}
