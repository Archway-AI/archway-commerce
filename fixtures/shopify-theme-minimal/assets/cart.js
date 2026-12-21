document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[action="/cart/add"]');
  if (!form) return;
  event.preventDefault();
  const response = await fetch('/cart/add.js', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ items: [{ id: Number(form.elements.id.value), quantity: 1 }] }),
  });
  if (response.ok) document.dispatchEvent(new CustomEvent('cart:updated'));
});
