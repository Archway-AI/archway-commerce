# Writes the gift card cart fixtures: python3 conformance/cart/build-gift-card-fixtures.py
#
# Hand-written, in the shape Shopify's published Storefront schema (2026-10, src/storefront.schema.graphql) gives Cart.appliedGiftCards, AppliedGiftCard
# and the cartGiftCardCodes{Add,Update,Remove} payloads, because mock.shop has no gift cards to record. They are replayed by flow.ts with the other
# Cart* fixtures. They need the demo card scripts/seed-mockshop.ts writes: code DEMO-GIFT-CARD-2026, 100.00, AppliedGiftCard id 4200000000001.
# One new cart of three 40.00 shirts (120.00 before shipping), so the card pays its whole 100.00 whatever shipping the server estimates and
# whatever discount code is configured: the values do not depend on either. The documents are Hydrogen's mutations (cartGiftCardCodesUpdate,
# cartGiftCardCodesAdd, cartGiftCardCodesRemove) and the skeleton's Cart query, with every AppliedGiftCard field selected.
import hashlib, json, pathlib

OUT = pathlib.Path(__file__).parent.parent / "fixtures"
CART = "gid://shopify/Cart/c1-6f1d0c2a9b7e4d3f8a5c1e2b3d4f5a6b?key=7c0b9a8d6e5f4a3b2c1d0e9f8a7b6c5d"
VARIANT = "gid://shopify/ProductVariant/43696932126742"
CARD = "gid://shopify/AppliedGiftCard/4200000000001"
LINE = "gid://shopify/CartLine/9100001"
CTX = {"country": "US", "language": "EN"}
M = "{amount currencyCode}"
APPLIED = f"appliedGiftCards{{id lastCharacters amountUsed{M} amountUsedV2{M} balance{M} balanceV2{M} presentmentAmountUsed{M}}}"
CART_SELECTION = (
    "id updatedAt lines(first:250){nodes{id quantity merchandise{...on ProductVariant{id}}}}discountCodes{applicable code}"
    f"cost{{subtotalAmount{M} totalAmount{M}}}{APPLIED}"
)
VARS = "$country:CountryCode$language:LanguageCode)@inContext(country:$country language:$language)"
money = lambda amount: {"amount": amount, "currencyCode": "CAD"}


def card(used, left):
    return {"id": CARD, "lastCharacters": "2026", "amountUsed": money(used), "amountUsedV2": money(used), "balance": money(left), "balanceV2": money(left), "presentmentAmountUsed": money(used)}


def cart(updated, applied):
    return {
        "id": CART, "updatedAt": updated,
        "lines": {"nodes": [{"id": LINE, "quantity": 3, "merchandise": {"id": VARIANT}}]},
        "discountCodes": [],
        # As Shopify answers (conformance/events fixture 098, a real capture): the total is what the cards leave of the items.
        "cost": {"subtotalAmount": money("120.0"), "totalAmount": money(f"{120 - sum(float(c['amountUsed']['amount']) for c in applied):.1f}")},
        "appliedGiftCards": applied,
    }


def mutation(name, args, argdefs, variables, updated, applied, payload_keys=("userErrors", "warnings")):
    field = name[0].lower() + name[1:]
    query = f"mutation {name}({argdefs}{VARS}{{{field}({args}){{cart{{{CART_SELECTION}}}userErrors{{code field message}}warnings{{code message target}}}}}}"
    payload = {"cart": cart(updated, applied), "userErrors": [], "warnings": []}
    return name, query, {**variables, **CTX}, {field: payload}


FIXTURES = [
    mutation("CartCreate", "input:$input", "$input:CartInput!", {"input": {"lines": [{"merchandiseId": VARIANT, "quantity": 3}], "giftCardCodes": ["DEMO-GIFT-CARD-2026"]}}, "2026-12-05T20:42:00Z", [card("100.0", "0.0")]),
    ("Cart", f"query Cart($id:ID!{VARS}{{cart(id:$id){{{CART_SELECTION}}}}}", {"id": CART, **CTX}, {"cart": cart("2026-12-05T20:42:10Z", [card("100.0", "0.0")])}),
    mutation("CartGiftCardCodesUpdate", "cartId:$cartId giftCardCodes:$giftCardCodes", "$cartId:ID!$giftCardCodes:[String!]!", {"cartId": CART, "giftCardCodes": []}, "2026-12-05T20:42:20Z", []),
    mutation("CartGiftCardCodesAdd", "cartId:$cartId giftCardCodes:$giftCardCodes", "$cartId:ID!$giftCardCodes:[String!]!", {"cartId": CART, "giftCardCodes": ["demo gift card 2026"]}, "2026-12-05T20:42:30Z", [card("100.0", "0.0")]),
    mutation("CartGiftCardCodesUpdate", "cartId:$cartId giftCardCodes:$giftCardCodes", "$cartId:ID!$giftCardCodes:[String!]!", {"cartId": CART, "giftCardCodes": ["DEMO-GIFT-CARD-2026"]}, "2026-12-05T20:42:35Z", [card("100.0", "0.0")]),
    mutation("CartGiftCardCodesRemove", "cartId:$cartId appliedGiftCardIds:$appliedGiftCardIds", "$cartId:ID!$appliedGiftCardIds:[ID!]!", {"cartId": CART, "appliedGiftCardIds": [CARD]}, "2026-12-05T20:42:40Z", []),
]

# Cart with delivery address (5.00 CAD Standard shipping unselected on Cart) and 100.00 gift card covering part of the 125.00 total.
SHIPPING_CART = "gid://shopify/Cart/c1-9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d?key=1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
SHIPPING_SELECTION = (
    CART_SELECTION
    + f"deliveryGroups(first:5){{nodes{{selectedDeliveryOption{{handle title}}deliveryOptions{{handle title deliveryMethodType estimatedCost{M}}}}}}}"
)
SHIPPING_QUERY = f"mutation CartCreate($input:CartInput!{VARS}{{cartCreate(input:$input){{cart{{{SHIPPING_SELECTION}}}userErrors{{code field message}}warnings{{code message target}}}}}}"
SHIPPING_VARS = {
    "input": {
        "lines": [{"merchandiseId": VARIANT, "quantity": 3}],
        "buyerIdentity": {"deliveryAddressPreferences": [{"deliveryAddress": {"address1": "150 Elgin St", "city": "Ottawa", "province": "ON", "country": "CA", "zip": "K2P 1L4"}}]},
        "giftCardCodes": ["DEMO-GIFT-CARD-2026"],
    },
    **CTX,
}
SHIPPING_DATA = {
    "cartCreate": {
        "cart": {
            **cart("2026-12-05T20:43:00Z", [card("100.0", "0.0")]),
            "id": SHIPPING_CART,
            "deliveryGroups": {"nodes": [{"selectedDeliveryOption": None, "deliveryOptions": [{"handle": "standard", "title": "Standard shipping", "deliveryMethodType": "SHIPPING", "estimatedCost": money("5.0")}]}]},
        },
        "userErrors": [],
        "warnings": [],
    }
}
FIXTURES.append(("CartCreate", SHIPPING_QUERY, SHIPPING_VARS, SHIPPING_DATA))

for name, query, variables, data in FIXTURES:
    digest = hashlib.sha1((query + json.dumps(variables, sort_keys=True)).encode()).hexdigest()[:10]
    body = {"op": name, "path": "/api/2026-10/graphql.json", "query": query, "variables": variables, "response": {"data": data}}
    (OUT / f"{name}--{digest}.json").write_text(json.dumps(body, indent=2) + "\n")
    print(name, digest)
