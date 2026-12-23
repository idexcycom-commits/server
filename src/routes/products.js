const json = (body, status = 200, corsHeaders = {}) => Response.json(body, { status, headers: corsHeaders });

function validateProduct(body = {}) {
  const { name, price, stock } = body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const numericPrice = Number(price);
  const numericStock = stock == null || stock === '' ? 0 : Number(stock);
  if (!cleanName || cleanName.length > 200) return { error: 'A product name of 1–200 characters is required.' };
  if (!Number.isFinite(numericPrice) || numericPrice < 0 || numericPrice > 10000000) return { error: 'Product price must be a valid non-negative amount.' };
  if (!Number.isSafeInteger(numericStock) || numericStock < 0 || numericStock > 1000000) return { error: 'Product stock must be a non-negative whole number.' };
  return { name: cleanName, price: numericPrice, stock: numericStock };
}

export async function handleProducts(request, env, url, corsHeaders) {
  if (request.method === 'POST' && url.pathname === '/api/admin/products') {
    try {
      const body = await request.json();
      const valid = validateProduct(body);
      if (valid.error) return json({ success: false, message: valid.error }, 400, corsHeaders);
      const { description, image, category } = body;
      const result = await env.d1_server.prepare(
        'INSERT INTO products (name, description, price, stock, image, category) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(valid.name, typeof description === 'string' ? description.slice(0, 10000) : '', valid.price, valid.stock,
        typeof image === 'string' ? image.slice(0, 2000) : '', typeof category === 'string' ? category.slice(0, 100) : '').run();
      return json({ success: true, message: 'Product added successfully', productId: result.meta.last_row_id }, 201, corsHeaders);
    } catch (err) {
      console.error('Create product error:', err);
      return json({ success: false, message: 'Unable to add product.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/admin/products') {
    try {
      const products = await env.d1_server.prepare('SELECT * FROM products ORDER BY id DESC').all();
      return json({ success: true, products: products.results }, 200, corsHeaders);
    } catch (err) {
      console.error('List products error:', err);
      return json({ success: false, message: 'Unable to retrieve products.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'PUT' && /^\/api\/admin\/products\/[^/]+$/.test(url.pathname)) {
    try {
      const productId = url.pathname.split('/').pop();
      if (!/^[1-9]\d*$/.test(productId)) return json({ success: false, message: 'Invalid product ID.' }, 400, corsHeaders);
      const body = await request.json();
      const valid = validateProduct(body);
      if (valid.error) return json({ success: false, message: valid.error }, 400, corsHeaders);
      const { description, image, category } = body;
      const result = await env.d1_server.prepare(
        'UPDATE products SET name = ?, description = ?, price = ?, stock = ?, image = ?, category = ? WHERE id = ?'
      ).bind(valid.name, typeof description === 'string' ? description.slice(0, 10000) : '', valid.price, valid.stock,
        typeof image === 'string' ? image.slice(0, 2000) : '', typeof category === 'string' ? category.slice(0, 100) : '', productId).run();
      if (result.meta.changes === 0) return json({ success: false, message: 'Product not found.' }, 404, corsHeaders);
      return json({ success: true, message: 'Product updated successfully.' }, 200, corsHeaders);
    } catch (err) {
      console.error('Update product error:', err);
      return json({ success: false, message: 'Unable to update product.' }, 500, corsHeaders);
    }
  }
  return null;
}
