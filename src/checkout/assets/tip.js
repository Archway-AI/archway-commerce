const tipForm = document.getElementById("tip-form");
if (tipForm) {
  const url = new URL(location.href);
  if (url.pathname.endsWith("/tip")) {
    url.pathname = url.pathname.slice(0, -4);
    history.replaceState(null, "", url);
  }
  const token = url.pathname.split("/").pop();
  tipForm.action = `/checkouts/cn/${token}/tip${url.search}`;
  tipForm.addEventListener("submit", (event) => {
    const form = document.getElementById("checkout-form");
    if (form.inert || form.getAttribute("aria-busy") === "true") return event.preventDefault();
    if (event.submitter?.value === "custom") {
      const input = tipForm.elements.namedItem("amount");
      const [whole, fraction = ""] = input.value.split(/[.,]/);
      tipForm.elements.namedItem("minor").value = whole + fraction.padEnd(Number(input.dataset.digits), "0");
    }
    form.dispatchEvent(new Event("input"));
    form.inert = true;
  });
}
