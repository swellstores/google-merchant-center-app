import { disconnect } from './lib/connection/connect';
import { contextFrom } from './lib/context';

export const config: SwellConfig = {
  description: 'Stop sending products to Google and forget the key',
  action: true,
};

/** The Disconnect action in the Connection section; its dialog asks whether to remove the products from Google too. */
export default async function (req: SwellRequest) {
  const removeProducts = (req.data as { remove_products?: unknown }).remove_products === true;
  const view = await disconnect(contextFrom(req), removeProducts);
  if (view.connection.last_error) return { message: `Disconnected. ${view.connection.last_error}` };
  return { message: removeProducts ? 'Disconnected. Google removes the products within a few hours.' : 'Disconnected.' };
}
