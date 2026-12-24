//! Store only the last Cloud provider and one model choice per provider.
//! Keep the selection independent of the browser origin and credential vault.
use crate::{model_state, provider::Cloud, routing};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const FILE: &str = "cloud-selection-v1.json";
const MAX_BYTES: u64 = 16 * 1024;
const SAVE_ERROR: &str =
    "마지막 API와 모델을 저장하지 못했어요. 설정 폴더의 쓰기 권한을 확인하세요.";

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Model {
    pub id: String,
    #[serde(default)]
    pub manual: bool,
}

impl Model {
    pub fn valid(&self) -> bool {
        model_state::valid_model_id(&self.id) && !routing::is_auto(&self.id)
    }
}

#[derive(Serialize)]
struct Choices {
    provider: Option<Cloud>,
    models: BTreeMap<Cloud, Model>,
}

impl Default for Choices {
    fn default() -> Self {
        Self {
            provider: Some(Cloud::default()),
            models: BTreeMap::new(),
        }
    }
}

impl Choices {
    fn read(dir: &Path) -> std::io::Result<Self> {
        let file = match fs::File::open(dir.join(FILE)) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e),
        };
        let mut bytes = Vec::new();
        file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Ok(Self::default());
        }
        // A retired provider must neither erase other choices nor silently
        // redirect requests to the first-run default.
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Saved {
            provider: String,
            models: BTreeMap<String, Model>,
        }
        let Ok(saved) = serde_json::from_slice::<Saved>(&bytes) else {
            return Ok(Self::default());
        };
        Ok(Self {
            provider: Cloud::parse(&saved.provider),
            models: saved
                .models
                .into_iter()
                .filter(|(_, model)| model.valid())
                .filter_map(|(name, model)| Some((Cloud::parse(&name)?, model)))
                .collect(),
        })
    }

    fn select(&mut self, provider: Cloud, model: Option<Model>) {
        self.provider = Some(provider);
        if let Some(model) = model {
            self.models.insert(provider, model);
        }
    }
}

#[derive(Default)]
pub struct History {
    dir: Option<PathBuf>,
    choices: Choices,
}

impl History {
    pub fn open() -> Self {
        let dir = model_state::profile_dir("openrouter").ok();
        let choices = dir
            .as_deref()
            .and_then(|d| Choices::read(d).ok())
            .unwrap_or_default();
        Self { dir, choices }
    }

    pub fn provider(&self) -> Option<Cloud> {
        self.choices.provider
    }

    pub fn model(&self, provider: Cloud) -> Option<&Model> {
        self.choices.models.get(&provider)
    }

    pub fn remember(&mut self, provider: Cloud, model: Option<Model>) -> crate::Result<()> {
        if model.as_ref().is_some_and(|m| !m.valid()) {
            return Err("모델 ID를 확인하세요.".into());
        }
        // Keep the choice for this session even on a read-only volume.
        self.choices.select(provider, model.clone());
        let dir = self.dir.as_deref().ok_or(SAVE_ERROR)?;
        fs::create_dir_all(dir).map_err(|_| SAVE_ERROR)?;
        let lock = model_state::private_file()
            .create(true)
            .truncate(false)
            .open(dir.join("cloud-selection-v1.lock"))
            .map_err(|_| SAVE_ERROR)?;
        lock.lock().map_err(|_| SAVE_ERROR)?;
        // Merge an update from another running copy before replacing the file.
        let mut choices = Choices::read(dir).map_err(|_| SAVE_ERROR)?;
        if choices.provider != Some(provider)
            || model
                .as_ref()
                .is_some_and(|m| choices.models.get(&provider) != Some(m))
        {
            choices.select(provider, model);
            let bytes = serde_json::to_vec(&choices).map_err(|_| SAVE_ERROR)?;
            model_state::replace_file(dir, &dir.join(FILE), &bytes).map_err(|_| SAVE_ERROR)?;
        }
        self.choices = choices;
        Ok(())
    }
}

#[test]
fn a_choice_made_in_another_running_copy_is_kept() {
    let dir = std::env::temp_dir().join(format!("vibdle-choice-{}", getrandom::u64().unwrap()));
    let open = || History {
        dir: Some(dir.clone()),
        choices: Choices::read(&dir).unwrap_or_default(),
    };
    let model = |id: &str| {
        Some(Model {
            id: id.into(),
            manual: false,
        })
    };
    let (mut first, mut second) = (open(), open());
    first.remember(Cloud::OpenAI, model("a")).unwrap();
    second.remember(Cloud::Anthropic, model("b")).unwrap();
    let merged = open();
    assert!(merged.provider() == Some(Cloud::Anthropic));
    assert_eq!(merged.model(Cloud::OpenAI).unwrap().id, "a");
    assert_eq!(merged.model(Cloud::Anthropic).unwrap().id, "b");
    fs::remove_dir_all(dir).unwrap();
}
