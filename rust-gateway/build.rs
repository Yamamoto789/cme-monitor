use prost::Message;
use prost_types::FileDescriptorSet;
fn main() {
    let path = "../.venv/rprotocol-0.91.0.0.pb";
    println!("cargo:rerun-if-changed={path}");
    let data = std::fs::read(path).expect("Prepare licensed local RProtocolAPI descriptors first");
    let set = FileDescriptorSet::decode(&*data).expect("Invalid local SDK");
    assert_eq!(set.file.len(), 25);
    prost_build::Config::new()
        .disable_comments(["."])
        .compile_fds(set)
        .unwrap();
}
