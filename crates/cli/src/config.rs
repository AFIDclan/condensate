use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::Deserialize;

/// `condensate.toml`, kept in a game's repository so pushing is a single command.
///
/// ```toml
/// game = "my-game"
///
/// cover = "art/cover.png"     # optional 2:3 poster
/// banner = "art/banner.png"   # optional 16:9 banner
/// screenshots = "art/screenshots"   # optional: a folder of images (in name order), or a list
///
/// [[build]]
/// platform = "windows-x64"
/// dir = "export/windows"
/// exe = "MyGame.exe"
///
/// [[build]]
/// platform = "linux-x64"
/// dir = "export/linux"
/// exe = "MyGame.x86_64"
/// ```
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectFile {
    pub game: String,
    pub server: Option<String>,
    /// Optional store artwork, uploaded by `condensate push` when it changes.
    pub cover: Option<PathBuf>,
    pub banner: Option<PathBuf>,
    pub screenshots: Option<Screenshots>,
    #[serde(default, rename = "build")]
    pub builds: Vec<ProjectBuild>,
    #[serde(skip)]
    pub art: ProjectArt,
}

#[derive(Debug, Default)]
pub struct ProjectArt {
    pub cover: Option<PathBuf>,
    pub banner: Option<PathBuf>,
    /// Image files, in store order. `Some(empty)` clears the store's screenshots.
    pub screenshots: Option<Vec<PathBuf>>,
}

/// `screenshots = "folder"` or `screenshots = ["a.png", "b.png"]`.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Screenshots {
    Folder(PathBuf),
    Files(Vec<PathBuf>),
}

/// Image files to use as screenshots: folders expand to the images in them, sorted by name.
pub fn screenshot_files(paths: &[PathBuf]) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    for p in paths {
        if p.is_dir() {
            let mut files: Vec<PathBuf> = std::fs::read_dir(p)
                .with_context(|| format!("reading {}", p.display()))?
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|f| {
                    let ext = f.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
                    f.is_file() && matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp")
                })
                .collect();
            files.sort();
            out.extend(files);
        } else if p.is_file() {
            out.push(p.clone());
        } else {
            bail!("{} doesn't exist", p.display());
        }
    }
    Ok(out)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectBuild {
    pub platform: String,
    pub dir: PathBuf,
    pub exe: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub workdir: Option<String>,
}

impl ProjectFile {
    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let mut project: Self = toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
        if project.builds.is_empty() {
            bail!("{} has no [[build]] sections", path.display());
        }
        // Build dirs are relative to the file, not to wherever the command was run.
        let base = path.parent().unwrap_or(Path::new("."));
        let resolve = |p: &Option<PathBuf>| p.as_ref().map(|p| if p.is_relative() { base.join(p) } else { p.clone() });
        let screenshots = match project.screenshots.take() {
            Some(Screenshots::Folder(p)) => Some(vec![p]),
            Some(Screenshots::Files(list)) => Some(list),
            None => None,
        };
        let screenshots = match screenshots {
            Some(list) => Some(screenshot_files(&list.iter().map(|p| resolve(&Some(p.clone())).unwrap()).collect::<Vec<_>>())?),
            None => None,
        };
        project.art = ProjectArt { cover: resolve(&project.cover), banner: resolve(&project.banner), screenshots };
        for b in &mut project.builds {
            if b.dir.is_relative() {
                b.dir = base.join(&b.dir);
            }
        }
        Ok(project)
    }
}
