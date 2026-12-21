# Writes the fixture files from the documents in this file. Run once when a document changes: python3 build-fixtures.py
# Every `query` is copied from its source, named in `source`. Every `response` is written by hand in the shape Shopify's published
# Customer Account API schema (2026-10) gives it, because no recording of a real customer exists (it would need a real shop and a
# real shopper). The values are examples; the runner compares shape, not values (see run.ts).
import json, pathlib, textwrap

OUT = pathlib.Path(__file__).parent / "fixtures"
for old in OUT.glob("*.json"):
    old.unlink()

SHOP = "vercel/shop lib/shopify/operations/customer/server.ts"
SKEL = "Shopify/hydrogen branch 2026-04 templates/skeleton/app/graphql/customer-account/"

ADDRESS_FRAGMENT = """  fragment AddressFields on CustomerAddress {
    address1
    address2
    city
    company
    countryCode
    firstName
    formatted
    id
    lastName
    phoneNumber
    zip
    zoneCode
  }"""
ORDER_SUMMARY = """  fragment OrderSummaryFields on Order {
    financialStatus
    fulfillmentStatus
    id
    name
    number
    processedAt
    totalPrice {
      amount
      currencyCode
    }
  }"""
ORDER_FULL = """  fragment OrderFields on Order {
    ...OrderSummaryFields
    lineItems(first: 50) {
      nodes {
        image {
          altText
          height
          url
          width
        }
        quantity
        title
        totalPrice {
          amount
          currencyCode
        }
        variantTitle
      }
    }
    shippingAddress {
      ...AddressFields
    }
    statusPageUrl
    subtotal {
      amount
      currencyCode
    }
    totalShipping {
      amount
      currencyCode
    }
    totalTax {
      amount
      currencyCode
    }
  }"""
SKEL_ADDRESS = """  fragment Address on CustomerAddress {
    id
    formatted
    firstName
    lastName
    company
    address1
    address2
    territoryCode
    zoneCode
    city
    zip
    phoneNumber
  }"""
SKEL_CUSTOMER = """  fragment Customer on Customer {
    id
    firstName
    lastName
    defaultAddress {
      ...Address
    }
    addresses(first: 6) {
      nodes {
        ...Address
      }
    }
  }"""

def q(text):
    return textwrap.dedent(text).strip()

money = lambda a: {"amount": a, "currencyCode": "CAD"}
address_example = {
    "id": "gid://shopify/CustomerAddress/1?model_name=CustomerAddress", "formatted": ["1 Main St", "Toronto, ON M5V 1A1", "Canada"],
    "firstName": "Ada", "lastName": "Lovelace", "company": None, "address1": "1 Main St", "address2": None, "territoryCode": "CA", "zoneCode": "ON",
    "city": "Toronto", "zip": "M5V 1A1", "phoneNumber": "+14165550100",
}
vercel_address = {k: v for k, v in address_example.items() if k != "territoryCode"} | {"countryCode": "CA"}
home = {"address1": "1 Main St", "city": "Toronto", "zoneCode": "ON", "countryCode": "CA", "zip": "M5V 1A1", "firstName": "Ada", "lastName": "Lovelace", "phoneNumber": "+14165550100"}
work = {"address1": "2 Work Ave", "city": "Ottawa", "zoneCode": "ON", "countryCode": "CA", "zip": "K1A 0B1", "firstName": "Ada", "lastName": "Lovelace", "phoneNumber": "+16135550100"}
order_summary = {"financialStatus": "PARTIALLY_REFUNDED", "fulfillmentStatus": "FULFILLED", "id": "gid://shopify/Order/1000000000000002?key=0123456789abcdef0123456789abcdef",
                 "name": "#1001", "number": 1001, "processedAt": "2026-12-06T14:54:44Z", "totalPrice": money("15.0")}
fixtures = []

def add(slug, source, query, variables, response, capture=None, note=None, kind="graphql"):
    fixtures.append({"slug": slug, "source": source, "note": note, "kind": kind, "query": q(query) if query else None, "variables": variables, "response": response, "capture": capture or {}})

# --- profile ---------------------------------------------------------------------------------------------------------------
add("customerUpdate--vercel-shop", f"{SHOP} CUSTOMER_UPDATE_MUTATION", """
    mutation customerUpdate($input: CustomerUpdateInput!) {
      customerUpdate(input: $input) {
        customer {
          firstName
          lastName
        }
        userErrors {
          field
          message
        }
      }
    }""", {"input": {"firstName": "Ada", "lastName": "Lovelace"}},
    {"data": {"customerUpdate": {"customer": {"firstName": "Ada", "lastName": "Lovelace"}, "userErrors": []}}})

add("CustomerUpdate--skeleton", f"{SKEL}CustomerUpdateMutation.ts", """
    mutation customerUpdate(
      $customer: CustomerUpdateInput!
      $language: LanguageCode
    ) @inContext(language: $language) {
      customerUpdate(input: $customer) {
        customer {
          firstName
          lastName
          emailAddress {
            emailAddress
          }
          phoneNumber {
            phoneNumber
          }
        }
        userErrors {
          code
          field
          message
        }
      }
    }""", {"customer": {"firstName": "Ada", "lastName": "Lovelace"}, "language": "EN"},
    {"data": {"customerUpdate": {"customer": {"firstName": "Ada", "lastName": "Lovelace", "emailAddress": {"emailAddress": "shopper@example.com"}, "phoneNumber": None}, "userErrors": []}}})

add("getCustomerProfile--vercel-shop", f"{SHOP} GET_CUSTOMER_PROFILE_QUERY", """
    query getCustomerProfile {
      customer {
        ...CustomerProfileFields
      }
    }
      fragment CustomerProfileFields on Customer {
        emailAddress {
          emailAddress
        }
        firstName
        lastName
      }""", {}, {"data": {"customer": {"emailAddress": {"emailAddress": "shopper@example.com"}, "firstName": "Ada", "lastName": "Lovelace"}}})

# --- addresses -------------------------------------------------------------------------------------------------------------
CREATE_VERCEL = """
    mutation customerAddressCreate($address: CustomerAddressInput!, $defaultAddress: Boolean) {
      customerAddressCreate(address: $address, defaultAddress: $defaultAddress) {
        customerAddress {
          id
        }
        userErrors {
          code
          field
          message
        }
      }
    }"""
add("getCustomerAddresses--vercel-shop--none", f"{SHOP} GET_CUSTOMER_ADDRESSES_QUERY", """
    query getCustomerAddresses {
      customer {
        addresses(first: 30) {
          nodes {
            ...AddressFields
          }
        }
        defaultAddress {
          id
        }
      }
    }
""" + ADDRESS_FRAGMENT, {}, {"data": {"customer": {"addresses": {"nodes": []}, "defaultAddress": None}}}, note="a customer with no saved address")

add("CustomerDetails--skeleton--none", f"{SKEL}CustomerDetailsQuery.ts", """
    query CustomerDetails($language: LanguageCode) @inContext(language: $language) {
      customer {
        ...Customer
      }
    }
""" + SKEL_CUSTOMER + "\n" + SKEL_ADDRESS, {"language": "EN"},
    {"data": {"customer": {"id": "gid://shopify/Customer/1", "firstName": "Ada", "lastName": "Lovelace", "defaultAddress": None, "addresses": {"nodes": []}}}})

add("customerAddressCreate--vercel-shop--default", f"{SHOP} CUSTOMER_ADDRESS_CREATE_MUTATION", CREATE_VERCEL, {"address": home, "defaultAddress": True},
    {"data": {"customerAddressCreate": {"customerAddress": {"id": address_example["id"]}, "userErrors": []}}}, capture={"home": "data.customerAddressCreate.customerAddress.id"})

add("customerAddressCreate--skeleton", f"{SKEL}CustomerAddressMutations.ts CREATE_ADDRESS_MUTATION", """
    mutation customerAddressCreate(
      $address: CustomerAddressInput!
      $defaultAddress: Boolean
      $language: LanguageCode
    ) @inContext(language: $language) {
      customerAddressCreate(
        address: $address
        defaultAddress: $defaultAddress
      ) {
        customerAddress {
          id
        }
        userErrors {
          code
          field
          message
        }
      }
    }""", {"address": work, "defaultAddress": False, "language": "EN"},
    {"data": {"customerAddressCreate": {"customerAddress": {"id": address_example["id"]}, "userErrors": []}}}, capture={"work": "data.customerAddressCreate.customerAddress.id"})

add("customerAddressCreate--userErrors", f"{SHOP} CUSTOMER_ADDRESS_CREATE_MUTATION", CREATE_VERCEL, {"address": {"city": "Toronto"}, "defaultAddress": False},
    {"data": {"customerAddressCreate": {"customerAddress": None, "userErrors": [{"code": "ADDRESS1_MISSING", "field": ["address", "address1"], "message": "Address1 can't be blank"}]}}},
    note="a refused address returns userErrors and no address, never an error in `errors`")

add("getCustomerAddresses--vercel-shop", f"{SHOP} GET_CUSTOMER_ADDRESSES_QUERY", """
    query getCustomerAddresses {
      customer {
        addresses(first: 30) {
          nodes {
            ...AddressFields
          }
        }
        defaultAddress {
          id
        }
      }
    }
""" + ADDRESS_FRAGMENT, {}, {"data": {"customer": {"addresses": {"nodes": [vercel_address]}, "defaultAddress": {"id": address_example["id"]}}}})

add("CustomerDetails--skeleton", f"{SKEL}CustomerDetailsQuery.ts", """
    query CustomerDetails($language: LanguageCode) @inContext(language: $language) {
      customer {
        ...Customer
      }
    }
""" + SKEL_CUSTOMER + "\n" + SKEL_ADDRESS, {"language": "EN"},
    {"data": {"customer": {"id": "gid://shopify/Customer/1", "firstName": "Ada", "lastName": "Lovelace", "defaultAddress": address_example, "addresses": {"nodes": [address_example]}}}})

add("customerAddressUpdate--vercel-shop", f"{SHOP} CUSTOMER_ADDRESS_UPDATE_MUTATION", """
    mutation customerAddressUpdate($address: CustomerAddressInput, $addressId: ID!, $defaultAddress: Boolean) {
      customerAddressUpdate(address: $address, addressId: $addressId, defaultAddress: $defaultAddress) {
        customerAddress {
          id
        }
        userErrors {
          code
          field
          message
        }
      }
    }""", {"address": {"city": "Hamilton"}, "addressId": "@work", "defaultAddress": False},
    {"data": {"customerAddressUpdate": {"customerAddress": {"id": address_example["id"]}, "userErrors": []}}})

add("customerAddressUpdate--skeleton", f"{SKEL}CustomerAddressMutations.ts UPDATE_ADDRESS_MUTATION", """
    mutation customerAddressUpdate(
      $address: CustomerAddressInput!
      $addressId: ID!
      $defaultAddress: Boolean
      $language: LanguageCode
   ) @inContext(language: $language) {
      customerAddressUpdate(
        address: $address
        addressId: $addressId
        defaultAddress: $defaultAddress
      ) {
        customerAddress {
          id
        }
        userErrors {
          code
          field
          message
        }
      }
    }""", {"address": work | {"city": "Kingston"}, "addressId": "@work", "defaultAddress": False, "language": "EN"},
    {"data": {"customerAddressUpdate": {"customerAddress": {"id": address_example["id"]}, "userErrors": []}}})

add("customerAddressDelete--default-refused", f"{SHOP} CUSTOMER_ADDRESS_DELETE_MUTATION", """
    mutation customerAddressDelete($addressId: ID!) {
      customerAddressDelete(addressId: $addressId) {
        deletedAddressId
        userErrors {
          code
          field
          message
        }
      }
    }""", {"addressId": "@home"},
    {"data": {"customerAddressDelete": {"deletedAddressId": None, "userErrors": [{"code": "DELETING_CUSTOMER_DEFAULT_ADDRESS_NOT_ALLOWED", "field": ["addressId"], "message": "Default address can't be deleted"}]}}},
    note="Shopify does not let a customer delete the default address")

add("customerAddressDelete--skeleton", f"{SKEL}CustomerAddressMutations.ts DELETE_ADDRESS_MUTATION", """
    mutation customerAddressDelete(
      $addressId: ID!
      $language: LanguageCode
    ) @inContext(language: $language) {
      customerAddressDelete(addressId: $addressId) {
        deletedAddressId
        userErrors {
          code
          field
          message
        }
      }
    }""", {"addressId": "@work", "language": "EN"},
    {"data": {"customerAddressDelete": {"deletedAddressId": address_example["id"], "userErrors": []}}})

# --- orders ----------------------------------------------------------------------------------------------------------------
add("getCustomerOrders--vercel-shop", f"{SHOP} GET_CUSTOMER_ORDERS_QUERY", """
    query getCustomerOrders($after: String, $before: String, $first: Int, $last: Int) {
      customer {
        orders(after: $after, before: $before, first: $first, last: $last, reverse: true, sortKey: PROCESSED_AT) {
          nodes {
            ...OrderSummaryFields
          }
          pageInfo {
            endCursor
            hasNextPage
            hasPreviousPage
            startCursor
          }
        }
      }
    }
""" + ORDER_SUMMARY, {"first": 10},
    {"data": {"customer": {"orders": {"nodes": [order_summary], "pageInfo": {"endCursor": "eyJsYXN0X2lkIjoxfQ==", "hasNextPage": False, "hasPreviousPage": False, "startCursor": "eyJsYXN0X2lkIjoxfQ=="}}}}},
    capture={"order": "data.customer.orders.nodes.0.id"})

add("CustomerOrders--skeleton", f"{SKEL}CustomerOrdersQuery.ts", """
    fragment OrderItem on Order {
      totalPrice {
        amount
        currencyCode
      }
      financialStatus
      fulfillmentStatus
      fulfillments(first: 1) {
        nodes {
          status
        }
      }
      id
      number
      confirmationNumber
      processedAt
    }
    fragment CustomerOrders on Customer {
      orders(
        sortKey: PROCESSED_AT,
        reverse: true,
        first: $first,
        last: $last,
        before: $startCursor,
        after: $endCursor,
        query: $query
      ) {
        nodes {
          ...OrderItem
        }
        pageInfo {
          hasPreviousPage
          hasNextPage
          endCursor
          startCursor
        }
      }
    }
    query CustomerOrders(
      $endCursor: String
      $first: Int
      $last: Int
      $startCursor: String
      $query: String
      $language: LanguageCode
    ) @inContext(language: $language) {
      customer {
        ...CustomerOrders
      }
    }""", {"first": 20, "language": "EN"},
    {"data": {"customer": {"orders": {"nodes": [{"totalPrice": money("15.0"), "financialStatus": "PARTIALLY_REFUNDED", "fulfillmentStatus": "FULFILLED", "fulfillments": {"nodes": [{"status": "SUCCESS"}]},
        "id": order_summary["id"], "number": 1001, "confirmationNumber": "K4N8Q2ZP7", "processedAt": "2026-12-06T14:54:44Z"}],
        "pageInfo": {"hasPreviousPage": False, "hasNextPage": False, "endCursor": "eyJsYXN0X2lkIjoxfQ==", "startCursor": "eyJsYXN0X2lkIjoxfQ=="}}}}})

add("getCustomerOrder--vercel-shop", f"{SHOP} GET_CUSTOMER_ORDER_QUERY", """
    query getCustomerOrder($id: ID!) {
      order(id: $id) {
        ...OrderFields
      }
    }
""" + ORDER_FULL + "\n" + ORDER_SUMMARY + "\n" + ADDRESS_FRAGMENT, {"id": "@order"},
    {"data": {"order": order_summary | {"lineItems": {"nodes": [{"image": None, "quantity": 1, "title": "Hoodie", "totalPrice": money("10.0"), "variantTitle": "Large"}]},
        "shippingAddress": vercel_address, "statusPageUrl": "https://shop.example/orders/status/0000/1000000000000002?sig=abc", "subtotal": money("10.0"), "totalShipping": money("5.0"), "totalTax": money("0.0")}}})

add("Order--skeleton", f"{SKEL}CustomerOrderQuery.ts", """
    fragment OrderMoney on MoneyV2 {
      amount
      currencyCode
    }
    fragment DiscountApplication on DiscountApplication {
      value {
        __typename
        ... on MoneyV2 {
          ...OrderMoney
        }
        ... on PricingPercentageValue {
          percentage
        }
      }
    }
    fragment OrderLineItemFull on LineItem {
      id
      title
      quantity
      price {
        ...OrderMoney
      }
      discountAllocations {
        allocatedAmount {
          ...OrderMoney
        }
        discountApplication {
          ...DiscountApplication
        }
      }
      totalDiscount {
        ...OrderMoney
      }
      image {
        altText
        height
        url
        id
        width
      }
      variantTitle
    }
    fragment Order on Order {
      id
      name
      confirmationNumber
      statusPageUrl
      fulfillmentStatus
      processedAt
      fulfillments(first: 1) {
        nodes {
          status
        }
      }
      totalTax {
        ...OrderMoney
      }
      totalPrice {
        ...OrderMoney
      }
      subtotal {
        ...OrderMoney
      }
      shippingAddress {
        name
        formatted(withName: true)
        formattedArea
      }
      discountApplications(first: 100) {
        nodes {
          ...DiscountApplication
        }
      }
      lineItems(first: 100) {
        nodes {
          ...OrderLineItemFull
        }
      }
    }
    query Order($orderId: ID!, $language: LanguageCode)
      @inContext(language: $language) {
      order(id: $orderId) {
        ... on Order {
          ...Order
        }
      }
    }""", {"orderId": "@order", "language": "EN"},
    {"data": {"order": {"id": order_summary["id"], "name": "#1001", "confirmationNumber": "K4N8Q2ZP7", "statusPageUrl": "https://shop.example/orders/status/0000/1000000000000002?sig=abc",
        "fulfillmentStatus": "FULFILLED", "processedAt": "2026-12-06T14:54:44Z", "fulfillments": {"nodes": [{"status": "SUCCESS"}]},
        "totalTax": money("0.0"), "totalPrice": money("15.0"), "subtotal": money("10.0"),
        "shippingAddress": {"name": "Ada Lovelace", "formatted": ["Ada Lovelace", "1 Main St", "Toronto, ON M5V 1A1", "Canada"], "formattedArea": "Toronto, ON, Canada"},
        "discountApplications": {"nodes": []},
        "lineItems": {"nodes": [{"id": "gid://shopify/LineItem/1", "title": "Hoodie", "quantity": 1, "price": money("10.0"), "discountAllocations": [], "totalDiscount": money("0.0"), "image": None, "variantTitle": "Large"}]}}}})

add("getCustomerOrder--unknown-id", f"{SHOP} GET_CUSTOMER_ORDER_QUERY", """
    query getCustomerOrder($id: ID!) {
      order(id: $id) {
        id
        name
      }
    }""", {"id": "gid://shopify/Order/1?key=00000000000000000000000000000000"}, {"data": {"order": None}}, note="an order that is not this customer's reads as null, never as someone else's")

# --- marketing consent ----------------------------------------------------------------------------------------------------
add("customerEmailMarketingSubscribe", "hand-written from the Customer Account API schema (Mutation.customerEmailMarketingSubscribe)", """
    mutation subscribe {
      customerEmailMarketingSubscribe {
        emailAddress {
          emailAddress
          marketingState
        }
        userErrors {
          code
          field
          message
        }
      }
    }""", {}, {"data": {"customerEmailMarketingSubscribe": {"emailAddress": {"emailAddress": "shopper@example.com", "marketingState": "SUBSCRIBED"}, "userErrors": []}}})

add("customerEmailMarketingUnsubscribe", "hand-written from the Customer Account API schema (Mutation.customerEmailMarketingUnsubscribe)", """
    mutation unsubscribe {
      customerEmailMarketingUnsubscribe {
        emailAddress {
          emailAddress
          marketingState
        }
        userErrors {
          code
          field
          message
        }
      }
    }""", {}, {"data": {"customerEmailMarketingUnsubscribe": {"emailAddress": {"emailAddress": "shopper@example.com", "marketingState": "UNSUBSCRIBED"}, "userErrors": []}}})

# --- the OpenID Connect documents ------------------------------------------------------------------------------------------------
add("openid-configuration", "Shopify's published discovery document at https://shopify.com/authentication/<shop id>/.well-known/openid-configuration; fields Hydrogen and OAuth clients read", None, {},
    {"issuer": "https://shopify.com/authentication/1", "authorization_endpoint": "https://shopify.com/authentication/1/oauth/authorize", "token_endpoint": "https://shopify.com/authentication/1/oauth/token",
     "end_session_endpoint": "https://shopify.com/authentication/1/logout", "jwks_uri": "https://shopify.com/authentication/1/.well-known/jwks.json",
     "response_types_supported": ["code"], "subject_types_supported": ["public"], "id_token_signing_alg_values_supported": ["RS256"], "scopes_supported": ["openid", "email", "customer-account-api:full"]},
    kind="http:/authentication/{shop}/.well-known/openid-configuration", note="the ID token algorithm differs (ES256 here); Hydrogen does not check the signature")
add("jwks", "RFC 7517 JSON Web Key Set at jwks_uri", None, {}, {"keys": [{"kty": "EC", "use": "sig", "alg": "ES256", "kid": "k1", "crv": "P-256", "x": "AAAA", "y": "BBBB"}]},
    kind="http:/authentication/{shop}/.well-known/jwks.json")

for i, f in enumerate(fixtures, 1):
    name = f"{i:02d}-{f.pop('slug')}.json"
    (OUT / name).write_text(json.dumps(f, indent=2, ensure_ascii=False) + "\n")
print(f"wrote {len(fixtures)} fixtures")
