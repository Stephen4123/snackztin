const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { db, serializeDoc } = require('../services/firebase');
const SITE_URL = 'https://snackztin.web.app';

async function generate() {
  console.log('🚀 Generating static product preview pages for WhatsApp & Social Crawlers...');

  try {
    const [productsSnap, settingsSnap] = await Promise.all([
      db.collection('choco_products').get(),
      db.collection('choco_store_settings').doc('1').get()
    ]);
    const products = productsSnap.docs.map(serializeDoc);
    const brand = (settingsSnap.exists && settingsSnap.data()?.brand_name) || 'SnackzTin';

    const indexHtmlPath = path.join(__dirname, '..', 'index.html');
    const templateHtml = fs.readFileSync(indexHtmlPath, 'utf8');

    const productsDir = path.join(__dirname, '..', 'product');
    if (fs.existsSync(productsDir)) {
      fs.rmSync(productsDir, { recursive: true, force: true });
    }
    fs.mkdirSync(productsDir, { recursive: true });

    let count = 0;
    for (const p of products) {
      const rawImg = (Array.isArray(p.images) && p.images[0]) || '';
      const imgUrl = rawImg.startsWith('http') ? rawImg : `${SITE_URL}${rawImg.startsWith('/') ? '' : '/'}${rawImg}`;
      const pageTitle = `${p.title} — ₹${p.price} | ${brand}`;
      
      let rawDesc = p.description || `Order ${p.title} at ₹${p.price} on ${brand}. Melt-free delivery across India.`;
      let pageDesc = rawDesc;
      if (rawDesc.length > 150) {
        const truncated = rawDesc.substring(0, 147);
        const lastSpace = truncated.lastIndexOf(' ');
        pageDesc = (lastSpace > 60 ? truncated.substring(0, lastSpace) : truncated) + '...';
      }
      const prodUrl = `${SITE_URL}/product/${p.id}`;

      let html = templateHtml;
      html = html.replace(/<title id="page-title">.*?<\/title>/i, `<title id="page-title">${pageTitle}</title>`);
      html = html.replace(/<meta name="title" content=".*?">/i, `<meta name="title" content="${pageTitle}">`);
      html = html.replace(/<meta name="description" content=".*?">/i, `<meta name="description" content="${pageDesc}">`);
      html = html.replace(/<meta property="og:title" id="og-title" content=".*?">/i, `<meta property="og:title" id="og-title" content="${pageTitle}">`);
      html = html.replace(/<meta property="og:description" id="og-desc" content=".*?">/i, `<meta property="og:description" id="og-desc" content="${pageDesc}">`);
      html = html.replace(/<meta property="og:image" id="og-image" content=".*?">/i, `<meta property="og:image" id="og-image" content="${imgUrl}">`);
      html = html.replace(/<meta property="og:image:secure_url" content=".*?">/i, `<meta property="og:image:secure_url" content="${imgUrl}">`);
      html = html.replace(/<meta property="og:url" content=".*?">/i, `<meta property="og:url" content="${prodUrl}">`);
      html = html.replace(/<meta name="twitter:title" content=".*?">/i, `<meta name="twitter:title" content="${pageTitle}">`);
      html = html.replace(/<meta name="twitter:description" content=".*?">/i, `<meta name="twitter:description" content="${pageDesc}">`);
      html = html.replace(/<meta name="twitter:image" content=".*?">/i, `<meta name="twitter:image" content="${imgUrl}">`);
      html = html.replace(/<link rel="image_src" href=".*?">/i, `<link rel="image_src" href="${imgUrl}">`);

      // Remove misleading hardcoded width/height so crawler uses native image aspect ratio
      html = html.replace(/<meta property="og:image:width" content=".*?">\s*/i, '');
      html = html.replace(/<meta property="og:image:height" content=".*?">\s*/i, '');

      // Write product/<id>/index.html
      const subDir = path.join(productsDir, p.id);
      if (!fs.existsSync(subDir)) {
        fs.mkdirSync(subDir, { recursive: true });
      }
      fs.writeFileSync(path.join(subDir, 'index.html'), html, 'utf8');
      count++;
    }

    console.log(`✅ Successfully pre-rendered ${count} product pages with Open Graph tags!`);
  } catch (err) {
    console.error('❌ Error generating product pages:', err);
  }
}

generate();
