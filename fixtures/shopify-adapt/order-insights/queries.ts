const query = `#graphql
  query OrderTotal($id: ID!) {
    order(id: $id) {
      id
      name
    }
  }
`;

const adjust = `mutation Adjust($input: OrderEditSetQuantityInput!) {
  orderEditSetQuantity(input: $input) {
    userErrors { field message }
  }
}`;

// `query AComment { nonexistent }` is not an operation sent by the app.
export { query, adjust };
