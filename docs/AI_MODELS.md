# AI models

NeurOptra segments with classical algorithms and a brain atlas out of the box. It contains **no
trained neural networks**. If you have a trained model and the right to use it, an administrator can
install it, and NeurOptra offers it to users for the images it was made for.

Two things follow from that:

* The quality of the result is the quality of the model you install. NeurOptra does not know how
  well a model works and has not validated any. Read its documentation, check on which patients and
  scanners it was trained, and test it on your own images before anybody relies on it.
* Every mask made by a model is marked as automated and unreviewed, names the model and its version,
  and carries the limitations you enter. A person has to compare it with the images.

## What can be installed

| Format | What it is | Needs |
|---|---|---|
| `monai-bundle` | A [MONAI bundle](https://monai.readthedocs.io/en/stable/mb_specification.html), as in the MONAI Model Zoo. Its own preprocessing and postprocessing are used | `torch`, `monai`, `pytorch-ignite`, `nibabel` |
| `nnunet` | The result folder of an nnU-Net v2 training, such as `nnUNetTrainer__nnUNetPlans__3d_fullres` | `torch`, `nnunetv2` |
| `command` | Any program that reads NIfTI and writes NIfTI: your own script, a container, another toolkit | What the program needs |

Models run as a separate process on the machine that runs the background jobs. The Python environment
of the models may be another one than that of NeurOptra. A graphics processor is not required by
NeurOptra, but most models are too slow without one.

## Installing a model

1. Choose a folder for all models that only administrators can change, and name it to NeurOptra:

   ```bash
   NEUROPTRA_MODELS_DIR=/srv/neuroptra/models
   ```

2. Install the AI libraries on the machine that runs the background jobs. This adds what the two formats
   need to the environment of NeurOptra, in the folder `backend`:

   ```bash
   pip install ".[ai]"
   ```

   They take several gigabytes and can also have an environment of their own. Then name its interpreter:

   ```bash
   NEUROPTRA_MODELS_PYTHON=/srv/neuroptra/ai/bin/python
   ```

3. Copy the model into a folder of its own, for example `/srv/neuroptra/models/glioma-mr`.

4. Add a file `neuroptra-model.json` to that folder. It is described below.

5. Restart NeurOptra and look at **Administration → System**, or run

   ```bash
   python -m neuroptra.cli check-config
   ```

   Every model is listed there with the reason if it cannot be used.

With Celery, `NEUROPTRA_MODELS_DIR` and the folder are needed on the API server **and** on the workers,
`NEUROPTRA_MODELS_PYTHON` only on the workers. The API server only reads the descriptions; it does not
need the AI libraries or a graphics processor, and the list does not say whether the workers have them.

## The description

```json
{
  "id": "glioma-mr",
  "name": "Glioma on contrast-enhanced MR",
  "version": "2.1",
  "format": "nnunet",
  "license": "CC BY 4.0",
  "source": "https://example.org/glioma-mr",
  "intended_use": "Research. Untreated gliomas of adults on 1.5 T and 3 T MR.",
  "inputs": [
    {"sequences": ["T1C"]},
    {"sequences": ["T1"]},
    {"sequences": ["T2"]},
    {"sequences": ["FLAIR"]}
  ],
  "outputs": [
    {"structure": "tumor", "name": "Tumor core", "labels": [1, 3]},
    {"structure": "edema", "labels": [2], "limitations": ["Includes infiltrating tumor."]}
  ],
  "limitations": ["Not trained on tumors that were operated on before."],
  "files": {
    "fold_0/checkpoint_final.pth": "<SHA-256 of the file>"
  },
  "folds": [0]
}
```

| Field | Meaning |
|---|---|
| `id` | Short, unique: lower-case letters, digits, `.`, `_`, `-` |
| `name`, `version` | Shown to users and stored with every mask |
| `format` | `monai-bundle`, `nnunet` or `command` |
| `license`, `intended_use` | Shown to administrators. Many published models forbid clinical or commercial use |
| `source` | Where the model comes from. Optional. Only `GET /api/system/capabilities` returns it; no page shows it |
| `inputs` | One entry per channel, in the order the model expects. The first is the series the user segments. `sequences` lists what is accepted, best first: `T1`, `T1C`, `T2`, `FLAIR`, `DWI`, `ADC`, `SWI`, `CT`, `CTA`, `MRA`, `MRV`, `PD` |
| `outputs` | What the result means. `structure` is a key of the structure catalogue (`GET /api/system/structures`). Either `labels` of a label map, or `channel` of a result with several channels (counted from 0), optionally without the voxels of `without_channels` |
| `limitations` | Stored with every mask and shown wherever its origin is shown |
| `files` | SHA-256 checksums. The model is refused if one of these files was changed. Name at least the weights. For MONAI bundles and commands, the checksum that is stored with each result covers every file of the folder, named here or not, except hidden ones and `__pycache__` |
| `max_spacing_mm` | Coarsest slices it is offered for. Default 6 |
| `min_extent_mm` | Smallest field of view along every axis. Default 100 |
| `orientation` | Direction of the voxel axes the model was trained with, such as `RAS` (default) or `LPS`. MONAI bundles usually turn the images themselves |
| `gpu` | `required`, `recommended` (default) or `no`. With `required` it is not offered on a machine without one. With Celery it is offered all the same, and the job says that the processor is missing |
| `timeout_minutes` | It is stopped after this time. Default 60. The whole job may not take longer than `NEUROPTRA_JOB_MAX_MINUTES` (180) |
| `priority` | The highest wins when several models offer the same structure. Default 0 |

If a model needs several sequences, NeurOptra uses the series of the case that are aligned with the
segmented one, and brings them onto its grid. Images of one examination usually count as aligned. Others
have to be registered first, and the registration has to be accepted.

**MONAI bundles** may also have `config_file` (default `configs/inference.json`), `meta_file`
(`configs/metadata.json`), `image_key` (`image`) and `overrides`, which replaces entries of the
configuration. The bundle has to follow the usual names `dataset`, `output_dir` and `bundle_root` and
has to save its result with `SaveImaged`. A result with one channel per structure needs `channel`
instead of `labels`.

**nnU-Net** folders may also have `folds` (default all five) and `checkpoint`. Only models trained on
NIfTI files are supported. If the model was trained on skull-stripped or otherwise prepared images,
use `command` and prepare them in your script.

**Commands** are given as a list, without a shell:

```json
"format": "command",
"command": ["{python}", "{model}/predict.py", "--t1c", "{input_0}", "--flair", "{input_1}", "--out", "{output}"]
```

`{input}` is the first image, `{input_0}`, `{input_1}` and so on are all of them, `{output}` is the
NIfTI file to write, `{model}` the folder of the model, `{python}` the interpreter from
`NEUROPTRA_MODELS_PYTHON`, and `{device}` either `cuda` or `cpu`. If an output is described with
`channel` and the result contains values between 0 and 1, NeurOptra takes them as probabilities, marks voxels
above 0.5 and shows their mean as confidence. With `labels`, values are only rounded to whole numbers, and
there is no confidence.

## Security

* **A model is a program.** MONAI bundles and PyTorch weights can contain code that runs when they are
  loaded. Install only what you trust, from its original source, and note the checksums.
* The process of a model does not receive the settings, keys and passwords of NeurOptra. It gets the
  images as NIfTI files without names, dates or identifiers, in a private directory that is removed
  afterwards.
* It runs as the same user as the background jobs. Nothing keeps it from using the network. Block
  outgoing connections of the workers in your firewall or container configuration; no model needs them.
* Nothing is sent to an AI service on the internet by NeurOptra itself.

## What was tested

The adapters were run with MONAI 1.6 and nnU-Net v2 on a CPU, with small networks trained for a minute
on synthetic images: files reach the model unchanged and in the right orientation, results come back
in the right place, and a job can be cancelled. The automated tests use stand-ins for both libraries.

Not tested: graphics processors, published models for real anatomy, cascaded nnU-Net models. No
statement about the medical quality of any model can be derived from this.
