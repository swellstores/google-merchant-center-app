import type { AppContext } from '../context';

export const MAX_VARIANTS = 500;

export interface VariantRow {
  id: string;
  name?: string;
  active?: boolean;
  archived?: boolean;
}

export interface ProductVariants {
  variants: VariantRow[];
  /** Every unarchived variant of the product, also those beyond the list. */
  total: number;
}

/**
 * Every variant of a product for the barcodes table: the admin hands a
 * component only the edit page's page of 25. One read; archived variants are
 * left out, as on the edit page.
 */
export async function productVariants(ctx: AppContext, productId: string): Promise<ProductVariants> {
  const answer = await ctx.swell.get(`/products/${productId}/variants`, {
    where: { archived: { $ne: true } },
    fields: 'id, name, active, archived',
    sort: 'name asc',
    limit: MAX_VARIANTS,
  });
  const results: any[] = Array.isArray(answer?.results) ? answer.results : [];
  const variants: VariantRow[] = results
    .filter((v) => typeof v?.id === 'string')
    .map(({ id, name, active, archived }) => ({ id, name, active, archived }));
  const total = typeof answer?.count === 'number' ? Math.max(answer.count, variants.length) : variants.length;
  return { variants, total };
}
