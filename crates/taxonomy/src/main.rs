use std::collections::HashSet;
use std::error::Error;
use std::io::{self, BufWriter, Read, Write};
use std::process::ExitCode;

use flate2::read::MultiGzDecoder;
use serde::{Deserialize, Serialize};

#[cfg(test)]
mod tests;

// Only the fields consumed by the catalog are materialized. In particular, the
// descriptions and return reasons repeated on every category are skipped.
#[derive(Deserialize)]
struct Release {
    verticals: Vec<Vertical>,
    attributes: Vec<Attribute>,
}

#[derive(Deserialize)]
struct Vertical {
    categories: Vec<Category>,
}

#[derive(Serialize)]
struct Taxonomy {
    categories: Vec<Category>,
    attributes: Vec<Attribute>,
}

#[derive(Deserialize, Serialize)]
struct Category {
    id: String,
    name: String,
    #[serde(rename(serialize = "parentId"))]
    parent_id: Option<String>,
    attributes: Vec<Reference>,
}

#[derive(Deserialize, Serialize)]
struct Reference {
    id: String,
    name: String,
    handle: String,
}

#[derive(Deserialize, Serialize)]
struct Attribute {
    id: String,
    name: String,
    values: Vec<Choice>,
}

#[derive(Deserialize, Serialize)]
struct Choice {
    id: String,
    name: String,
}

const CATEGORY: &str = "gid://shopify/TaxonomyCategory/";
const ATTRIBUTE: &str = "gid://shopify/TaxonomyAttribute/";
const VALUE: &str = "gid://shopify/TaxonomyValue/";

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn bare_id(id: &mut String, prefix: &str) -> Result<(), String> {
    let Some(suffix) = id.strip_prefix(prefix) else {
        return Err(format!("Expected {prefix} ID, found {id}"));
    };
    let valid = if prefix == CATEGORY {
        let mut parts = suffix.split('-');
        let root = parts.next().unwrap_or_default();
        !root.is_empty()
            && root
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && parts.all(digits)
    } else {
        digits(suffix)
    };
    if !valid {
        return Err(format!("Invalid taxonomy ID {id}"));
    }
    id.drain(..prefix.len());
    Ok(())
}

fn check_name(name: &str, id: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err(format!("Missing name for taxonomy ID {id}"));
    }
    Ok(())
}

fn project(mut source: Release) -> Result<Taxonomy, String> {
    let mut attributes = HashSet::new();
    let mut values = HashSet::new();
    for attribute in &mut source.attributes {
        bare_id(&mut attribute.id, ATTRIBUTE)?;
        check_name(&attribute.name, &attribute.id)?;
        if !attributes.insert(attribute.id.as_str()) {
            return Err(format!("Duplicate attribute {}", attribute.id));
        }
        for choice in &mut attribute.values {
            bare_id(&mut choice.id, VALUE)?;
            check_name(&choice.name, &choice.id)?;
            if !values.insert(choice.id.as_str()) {
                return Err(format!("Duplicate value {}", choice.id));
            }
        }
    }

    let mut categories: Vec<_> = source
        .verticals
        .into_iter()
        .flat_map(|v| v.categories)
        .collect();
    if categories.is_empty() {
        return Err("Taxonomy has no categories".to_owned());
    }
    for category in &mut categories {
        bare_id(&mut category.id, CATEGORY)?;
        let id = category.id.as_str();
        check_name(&category.name, id)?;
        if let Some(parent) = &mut category.parent_id {
            bare_id(parent, CATEGORY)?;
        }
        if category.parent_id.as_deref() != id.rsplit_once('-').map(|(parent, _)| parent) {
            return Err(format!("Incorrect parent for category {id}"));
        }
        // Extended attributes share a choice list and ID, but have distinct handles
        // and names on the same category. Preserve the release's order and labels.
        let mut handles = HashSet::new();
        for link in &mut category.attributes {
            bare_id(&mut link.id, ATTRIBUTE)?;
            check_name(&link.name, &link.id)?;
            if !attributes.contains(link.id.as_str()) {
                return Err(format!(
                    "Category {id} references unknown attribute {}",
                    link.id
                ));
            }
            if link.handle.trim().is_empty() || !handles.insert(link.handle.as_str()) {
                return Err(format!("Missing or duplicate handle in category {id}"));
            }
        }
    }
    categories.sort_by_key(|c| c.id.bytes().filter(|b| *b == b'-').count());
    let mut category_ids = HashSet::new();
    for category in &categories {
        if !category_ids.insert(category.id.as_str()) {
            return Err(format!("Duplicate category {}", category.id));
        }
        if let Some(parent) = &category.parent_id
            && !category_ids.contains(parent.as_str())
        {
            return Err(format!(
                "Category {} has missing parent {parent}",
                category.id
            ));
        }
    }
    Ok(Taxonomy {
        categories,
        attributes: source.attributes,
    })
}

// The pinned English release expands to 431,643,939 bytes. Allow room for
// growth, but stop inflating at 1 GiB even if the gzip header suggests less.
const MAX_JSON_BYTES: u64 = 1024 * 1024 * 1024;

fn read_release(reader: impl Read, limit: u64) -> Result<Release, Box<dyn Error>> {
    let mut buf = Vec::new();
    reader.take(limit + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > limit {
        return Err(format!("Taxonomy exceeds the {limit} byte uncompressed JSON limit").into());
    }
    let source = serde_json::from_slice(&buf)?;
    drop(buf);
    Ok(source)
}

fn run(mut input: impl Read, mut output: impl Write) -> Result<(), Box<dyn Error>> {
    let mut header = [0; 2];
    input.read_exact(&mut header)?;
    let bytes = header.as_slice().chain(input);
    let source = if header == [0x1f, 0x8b] {
        read_release(MultiGzDecoder::new(bytes), MAX_JSON_BYTES)?
    } else {
        read_release(bytes, MAX_JSON_BYTES)?
    };
    serde_json::to_writer(&mut output, &project(source)?)?;
    output.flush()?;
    Ok(())
}

fn main() -> ExitCode {
    match run(io::stdin().lock(), BufWriter::new(io::stdout().lock())) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Taxonomy projection failed: {error}");
            ExitCode::FAILURE
        }
    }
}
