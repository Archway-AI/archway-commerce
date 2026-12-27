use super::{read_release, run};
use serde_json::{Value, json};

fn fixture() -> Value {
    json!({
        "verticals": [{"categories": [
            {"id": "gid://shopify/TaxonomyCategory/tt-4", "name": "Car", "parent_id": "gid://shopify/TaxonomyCategory/tt",
             "attributes": [{"id": "gid://shopify/TaxonomyAttribute/15", "name": "Wheel color", "handle": "wheel-color"}]},
            {"id": "gid://shopify/TaxonomyCategory/tt", "name": "Toy", "parent_id": null, "attributes": []}
        ]}],
        "attributes": [{"id": "gid://shopify/TaxonomyAttribute/15", "name": "Color",
            "values": [{"id": "gid://shopify/TaxonomyValue/31", "name": "Yellow"}]}]
    })
}

fn rejects(source: Value, expected: &str) {
    let mut output = Vec::new();
    let error = run(source.to_string().as_bytes(), &mut output).unwrap_err();
    assert!(error.to_string().contains(expected), "{error}");
    assert!(output.is_empty());
}

#[test]
fn enforce_limit_on_decoded_bytes_before_parsing() {
    let sample = fixture().to_string();
    let size = sample.len() as u64;
    assert!(read_release(sample.as_bytes(), size).is_ok());
    let error = read_release(sample.as_bytes(), size - 1).err().unwrap();
    assert!(error.to_string().contains("uncompressed JSON limit"));
}

#[test]
fn parent_must_match_id_and_exist() {
    let mut source = fixture();
    source["verticals"][0]["categories"][0]["parent_id"] = Value::Null;
    rejects(source, "Incorrect parent");
    let mut source = fixture();
    source["verticals"][0]["categories"]
        .as_array_mut()
        .unwrap()
        .pop();
    rejects(source, "missing parent tt");
    rejects(json!({"verticals": [], "attributes": []}), "no categories");
}

#[test]
fn wrong_gid_type_or_invalid_path_fails() {
    let mut source = fixture();
    source["attributes"][0]["values"][0]["id"] = json!("gid://shopify/Product/31");
    rejects(source, "TaxonomyValue");
    let mut source = fixture();
    source["verticals"][0]["categories"][0]["id"] = json!("gid://shopify/TaxonomyCategory/tt-");
    rejects(source, "Invalid taxonomy ID");
}

#[test]
fn duplicate_ids_and_handles_fail_before_serialization() {
    for (pointer, error) in [
        ("/verticals/0/categories", "Duplicate category"),
        ("/attributes", "Duplicate attribute"),
        ("/attributes/0/values", "Duplicate value"),
        ("/verticals/0/categories/0/attributes", "duplicate handle"),
    ] {
        let mut source = fixture();
        let list = source.pointer_mut(pointer).unwrap().as_array_mut().unwrap();
        list.push(list[0].clone());
        rejects(source, error);
    }
}
