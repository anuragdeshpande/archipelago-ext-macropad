use crate::extension::{MacroPadState, SyncMask};
use crate::model::{ActionKind, ControlBinding, ControlKind, DeviceDefinition, FolderPage};

impl MacroPadState {
    pub(crate) fn active_folder_page_count(&self, dev_id: &str, prof_id: &str) -> usize {
        let Some(fid) = self
            .editor_folder_stacks
            .get(&(dev_id.to_string(), prof_id.to_string()))
            .and_then(|s| s.last())
            .map(|f| f.folder_id.as_str())
        else {
            return 1;
        };
        self.config
            .device_config(dev_id)
            .and_then(|c| c.profiles.iter().find(|p| p.id == prof_id))
            .and_then(|p| p.folders.get(fid))
            .map(|f| f.page_count())
            .unwrap_or(1)
    }

    pub(crate) fn guard_slot_back(
        &mut self,
        dev_id: &str,
        prof_id: &str,
        ctrl_id: &str,
        slot: &str,
        next: Option<&ActionKind>,
    ) -> bool {
        slot == "primary" && self.guard_last_back_key(dev_id, prof_id, ctrl_id, next)
    }

    pub(crate) fn guard_last_back_key(
        &mut self,
        dev_id: &str,
        prof_id: &str,
        ctrl_id: &str,
        next: Option<&ActionKind>,
    ) -> bool {
        let Some(frame) = self
            .editor_folder_stacks
            .get(&(dev_id.to_string(), prof_id.to_string()))
            .and_then(|s| s.last())
        else {
            return false;
        };
        let is_last_back = self
            .config
            .device_config(dev_id)
            .and_then(|c| c.profiles.iter().find(|p| p.id == prof_id))
            .and_then(|p| p.folders.get(&frame.folder_id))
            .is_some_and(|folder| {
                folder.page_back_count(frame.page_index) <= 1
                    && folder
                        .page_bindings(frame.page_index)
                        .iter()
                        .any(|b| b.control_id == ctrl_id && matches!(b.primary_action, ActionKind::FolderBack))
            });
        if is_last_back && next.is_none_or(|a| !matches!(a, ActionKind::FolderBack)) {
            self.folder_notices.insert(
                format!("{dev_id}:{prof_id}"),
                "Every folder page requires at least one Folder Back key. Assign a Back key to another slot before replacing this one.".into(),
            );
            return true;
        }
        false
    }

    pub(crate) fn add_folder_page(&mut self, dev_def: &DeviceDefinition, prof_id: &str) -> SyncMask {
        let key = (dev_def.id.clone(), prof_id.to_string());
        let Some(fid) = self
            .editor_folder_stacks
            .get(&key)
            .and_then(|s| s.last())
            .map(|f| f.folder_id.clone())
        else {
            return SyncMask::NONE;
        };
        let back_ctrl = dev_def
            .controls
            .last()
            .map(|c| c.id.clone())
            .unwrap_or_else(|| "k1".into());
        let mut new_idx = 0usize;
        let cfg = self.config.ensure_device_config(dev_def);
        if let Some(folder) = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == prof_id)
            .and_then(|p| p.folders.get_mut(&fid))
        {
            folder.pages.push(FolderPage {
                bindings: vec![ControlBinding {
                    control_id: back_ctrl,
                    custom_label: Some("Back".into()),
                    custom_icon: None,
                    primary_action: ActionKind::FolderBack,
                    hold_action: None,
                    double_tap_action: None,
                }],
            });
            new_idx = folder.pages.len().saturating_sub(1);
        }
        if let Some(stack) = self.editor_folder_stacks.get_mut(&key) {
            if let Some(top) = stack.last_mut() {
                top.page_index = new_idx;
            }
        }
        self.folder_notices.remove(&format!("{}:{prof_id}", dev_def.id));
        self.sync_active_engine_folder(&dev_def.id, prof_id);
        SyncMask::ALL
    }

    pub(crate) fn remove_current_folder_page(
        &mut self,
        dev_def: &DeviceDefinition,
        prof_id: &str,
    ) -> SyncMask {
        let key = (dev_def.id.clone(), prof_id.to_string());
        let Some((fid, page_idx)) = self
            .editor_folder_stacks
            .get(&key)
            .and_then(|s| s.last())
            .map(|f| (f.folder_id.clone(), f.page_index))
        else {
            return SyncMask::NONE;
        };
        let mut new_len = 1usize;
        let cfg = self.config.ensure_device_config(dev_def);
        if let Some(folder) = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == prof_id)
            .and_then(|p| p.folders.get_mut(&fid))
        {
            if folder.pages.len() <= 1 {
                return SyncMask::NONE;
            }
            if page_idx < folder.pages.len() {
                folder.pages.remove(page_idx);
            }
            new_len = folder.pages.len().max(1);
        }
        if let Some(stack) = self.editor_folder_stacks.get_mut(&key) {
            if let Some(top) = stack.last_mut() {
                top.page_index = top.page_index.min(new_len.saturating_sub(1));
            }
        }
        self.folder_notices.remove(&format!("{}:{prof_id}", dev_def.id));
        self.sync_active_engine_folder(&dev_def.id, prof_id);
        SyncMask::ALL
    }

    pub(crate) fn auto_place_folder_pagination(
        &mut self,
        dev_def: &DeviceDefinition,
        prof_id: &str,
    ) -> SyncMask {
        let key = (dev_def.id.clone(), prof_id.to_string());
        let Some(fid) = self
            .editor_folder_stacks
            .get(&key)
            .and_then(|s| s.last())
            .map(|f| f.folder_id.clone())
        else {
            return SyncMask::NONE;
        };
        let control_ids: Vec<String> = dev_def
            .controls
            .iter()
            .filter(|c| c.kind == ControlKind::Button)
            .map(|c| c.id.clone())
            .collect();
        let cfg = self.config.ensure_device_config(dev_def);
        let Some(folder) = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == prof_id)
            .and_then(|p| p.folders.get_mut(&fid))
        else {
            return SyncMask::NONE;
        };
        let total = folder.pages.len();
        for (idx, page) in folder.pages.iter_mut().enumerate() {
            let mut place_if_missing = |needed: ActionKind, label: &str| {
                let already = page.bindings.iter().any(|b| {
                    std::mem::discriminant(&b.primary_action) == std::mem::discriminant(&needed)
                });
                if already {
                    return;
                }
                let free_id = control_ids.iter().rev().find(|cid| {
                    page.bindings.iter().all(|b| {
                        &b.control_id != *cid || matches!(b.primary_action, ActionKind::Disabled)
                    })
                });
                if let Some(cid) = free_id.cloned() {
                    if let Some(b) = page.bindings.iter_mut().find(|b| b.control_id == cid) {
                        b.primary_action = needed;
                        b.custom_label = Some(label.into());
                    } else {
                        page.bindings.push(ControlBinding {
                            control_id: cid,
                            custom_label: Some(label.into()),
                            custom_icon: None,
                            primary_action: needed,
                            hold_action: None,
                            double_tap_action: None,
                        });
                    }
                }
            };
            place_if_missing(ActionKind::FolderBack, "Back");
            if total > 1 && idx + 1 < total {
                place_if_missing(ActionKind::FolderPageNext, "Next");
            }
            if total > 1 && idx > 0 {
                place_if_missing(ActionKind::FolderPagePrev, "Prev");
            }
        }
        self.folder_notices.remove(&format!("{}:{prof_id}", dev_def.id));
        SyncMask::ALL
    }

    pub(crate) fn select_folder_page(
        &mut self,
        dev_id: &str,
        prof_id: &str,
        page_index: usize,
    ) -> SyncMask {
        let page_count = self.active_folder_page_count(dev_id, prof_id);
        let key = (dev_id.to_string(), prof_id.to_string());
        let Some(stack) = self.editor_folder_stacks.get_mut(&key) else {
            return SyncMask::NONE;
        };
        let Some(top) = stack.last_mut() else {
            return SyncMask::NONE;
        };
        top.page_index = page_index.min(page_count.saturating_sub(1));
        self.folder_notices.remove(&format!("{dev_id}:{prof_id}"));
        self.selected_controls.remove(dev_id);
        self.sync_active_engine_folder(dev_id, prof_id);
        SyncMask::LCD_AND_SURFACES
    }

    pub(crate) fn reorder_folder_page(
        &mut self,
        dev_def: &DeviceDefinition,
        prof_id: &str,
        from_idx: usize,
        to_idx: usize,
    ) -> SyncMask {
        let key = (dev_def.id.clone(), prof_id.to_string());
        let Some(fid) = self
            .editor_folder_stacks
            .get(&key)
            .and_then(|s| s.last())
            .map(|f| f.folder_id.clone())
        else {
            return SyncMask::NONE;
        };
        let mut final_dest = None;
        let cfg = self.config.ensure_device_config(dev_def);
        if let Some(folder) = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == prof_id)
            .and_then(|p| p.folders.get_mut(&fid))
        {
            if from_idx < folder.pages.len() && to_idx < folder.pages.len() && from_idx != to_idx {
                let page = folder.pages.remove(from_idx);
                folder.pages.insert(to_idx, page);
                final_dest = Some(to_idx);
            }
        }
        let Some(dest) = final_dest else {
            return SyncMask::NONE;
        };
        if let Some(stack) = self.editor_folder_stacks.get_mut(&key) {
            if let Some(top) = stack.last_mut() {
                top.page_index = dest;
            }
        }
        self.folder_notices.remove(&format!("{}:{prof_id}", dev_def.id));
        self.selected_controls.remove(&dev_def.id);
        self.sync_active_engine_folder(&dev_def.id, prof_id);
        SyncMask::ALL
    }

    pub(crate) fn sync_active_engine_folder(&mut self, dev_id: &str, prof_id: &str) {
        let is_active = self
            .config
            .device_config(dev_id)
            .is_some_and(|c| c.active_profile_id == prof_id);
        if !is_active {
            return;
        }
        let desired = self
            .editor_folder_stacks
            .get(&(dev_id.to_string(), prof_id.to_string()))
            .cloned()
            .unwrap_or_default();
        let page_counts: Vec<usize> = desired
            .iter()
            .map(|frame| {
                self.config
                    .device_config(dev_id)
                    .and_then(|c| c.profiles.iter().find(|p| p.id == prof_id))
                    .and_then(|p| p.folders.get(&frame.folder_id))
                    .map(|f| f.page_count())
                    .unwrap_or(1)
            })
            .collect();
        for (key, drv) in &self.drivers {
            if drv.blueprint().id == dev_id {
                let eng = self.engines.entry(key.clone()).or_default();
                eng.reset_folders();
                for (frame, pages) in desired.iter().zip(page_counts.iter().copied()) {
                    eng.enter_folder(&frame.folder_id);
                    eng.set_folder_page(frame.page_index, pages);
                }
            }
        }
    }
}
