import { errorResponse, requireAdmin } from './lib/admin';
import { previewContext, productIdOf, productStatusView } from './lib/admin/product-status';
import { productVariants } from './lib/admin/product-variants';
import { contextFrom } from './lib/context';

export const config: SwellConfig = {
  description: 'A product\'s Google status, its variants and the preview context, for the product components',
  route: { methods: ['get'], cache: { timeout: 0 } },
};

export async function get(req: SwellRequest) {
  requireAdmin(req);
  const ctx = contextFrom(req);
  try {
    if (req.query.view === 'preview') return await previewContext(ctx);
    if (req.query.view === 'variants') return await productVariants(ctx, productIdOf(req.query.id));
    return await productStatusView(ctx, productIdOf(req.query.id), req.query.live !== '0');
  } catch (error) {
    return errorResponse(error);
  }
}
