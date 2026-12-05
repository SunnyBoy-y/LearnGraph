import productMarkUrl from '../../../public/favicon.svg?inline'

/** Decorative beside the product name or inside an already labeled control. */
export function ProductMark({ className }: { className?: string }) {
  return <img alt="" aria-hidden="true" className={className} src={productMarkUrl} width={48} height={48} draggable={false} />
}
