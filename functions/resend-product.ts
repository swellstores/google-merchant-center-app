import { productIdOf, resendProduct } from './lib/admin/product-status';
import { AppError, contextFrom } from './lib/context';

export const config: SwellConfig = {
  description: 'Queue a product to be sent to Google again',
  action: true,
};

/** The Resend to Google button on a product's Google tab. */
export default async function (req: SwellRequest) {
  const action = (req.data as { $action?: { record_id?: string } }).$action;
  try {
    await resendProduct(contextFrom(req), productIdOf(action?.record_id));
  } catch (error) {
    if (error instanceof AppError) throw new SwellError(error.message, { status: error.status });
    throw error;
  }
  return { message: 'Queued. Google gets the product within a minute.' };
}
