'use strict';
/* eslint-disable no-template-curly-in-string */
/* eslint-disable import/prefer-default-export */
// VMAF Scoring Flow (new flow, 2026-11-19): scores a finished file against the file named by its own TDARR_SOURCE_FILE tag and writes the result into the finished file's TDARR_VMAF_SCORE tag. It does not encode, remux or replace anything.
// Path: Input File, Mark encoded file (Flow Variable encodedFile = the input file), Read Source File Tag (sets the Flow Variable sourceFile; fails the job when the tag is missing, when no file exists at that path on the node running it, or when that file is the working file itself), Set working file to source, so the next checks read the source's video codec: av1 goes to a node tagged vmaf,av1, msmpeg4v3, msmpeg4v2, msmpeg4v1 and h263 to a node tagged vmaf,cpudecode (a node that scores these on the CPU), everything else to a node tagged vmaf (Tags: Worker Type, GPU worker). Set working file to encode switches back, then Check Video Resolution and Check 10 Bit Video (the same branching as the Encoder's VMAF branch), one of four Run VMAF Quality Check nodes with Reference file {{{args.variables.user.sourceFile}}}, then Tag VMAF Score on both the pass and the fail output (the score is recorded either way; Run VMAF's minimums are left at the plugin defaults and only decide which output is used).
// The file scored and tagged is the input file itself (no copy into the work folder), so Tag VMAF Score edits the library file in place with mkvpropedit; it keeps the file's other TDARR_ tags and does not touch streams. Matroska files only.
// details() carries the flow's own _id (the first field below), as the other templates do. Adding this file from Add Flow > Local was reported to prompt Replace when a flow with this _id already exists.
Object.defineProperty(exports, '__esModule', { value: true });
exports.details = void 0;
const details = () => ({
    "_id": "bdelima/VmafScoring",
    "name": "VMAF Scoring Flow",
    "description": "VMAF Scoring Flow",
    "tags": "",
    "flowPlugins": [
      {
        "name": "Input File",
        "sourceRepo": "Community",
        "pluginName": "inputFile",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsInput",
        "position": {
          "x": 0,
          "y": -132
        }
      },
      {
        "name": "Route to av1 VMAF node",
        "sourceRepo": "Community",
        "pluginName": "tagsWorkerType",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsRoute",
        "position": {
          "x": -156,
          "y": 108
        },
        "inputsDB": {
          "requiredWorkerType": "GPU",
          "requiredNodeTags": "vmaf,av1"
        }
      },
      {
        "name": "Read Source File Tag",
        "sourceRepo": "Local",
        "pluginName": "readSourceFileTag",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsReadSrc",
        "position": {
          "x": 0,
          "y": -60
        }
      },
      {
        "name": "Check Video Resolution",
        "sourceRepo": "Community",
        "pluginName": "checkVideoResolution",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsRes",
        "position": {
          "x": 0,
          "y": 216
        }
      },
      {
        "name": "Check 10 Bit Video",
        "sourceRepo": "Community",
        "pluginName": "check10Bit",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsBit",
        "position": {
          "x": -120,
          "y": 312
        }
      },
      {
        "name": "Check 10 Bit Video (4k)",
        "sourceRepo": "Community",
        "pluginName": "check10Bit",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsBit4k",
        "position": {
          "x": 240,
          "y": 312
        }
      },
      {
        "name": "Run VMAF Quality Check (8 bit)",
        "sourceRepo": "Local",
        "pluginName": "runVmaf",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsVmaf8",
        "position": {
          "x": -240,
          "y": 420
        },
        "inputsDB": {
          "referenceFile": "{{{args.variables.user.sourceFile}}}",
          "gpuDevice": "/dev/nvidiactl,/dev/dxg",
          "gpuOnly": "true",
          "pixelFormat": "yuv420p"
        }
      },
      {
        "name": "Run VMAF Quality Check (10 bit)",
        "sourceRepo": "Local",
        "pluginName": "runVmaf",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsVmaf10",
        "position": {
          "x": -48,
          "y": 408
        },
        "inputsDB": {
          "referenceFile": "{{{args.variables.user.sourceFile}}}",
          "gpuDevice": "/dev/nvidiactl,/dev/dxg",
          "gpuOnly": "true",
          "pixelFormat": "yuv420p10le"
        }
      },
      {
        "name": "Run VMAF Quality Check (4K, 8 bit)",
        "sourceRepo": "Local",
        "pluginName": "runVmaf",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsVmaf4k8",
        "position": {
          "x": 144,
          "y": 408
        },
        "inputsDB": {
          "referenceFile": "{{{args.variables.user.sourceFile}}}",
          "gpuDevice": "/dev/nvidiactl,/dev/dxg",
          "gpuOnly": "true",
          "pixelFormat": "yuv420p",
          "model": "vmaf_4k_v0.6.1"
        }
      },
      {
        "name": "Run VMAF Quality Check (4K, 10 bit)",
        "sourceRepo": "Local",
        "pluginName": "runVmaf",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsVmaf4k10",
        "position": {
          "x": 336,
          "y": 420
        },
        "inputsDB": {
          "referenceFile": "{{{args.variables.user.sourceFile}}}",
          "gpuDevice": "/dev/nvidiactl,/dev/dxg",
          "gpuOnly": "true",
          "pixelFormat": "yuv420p10le",
          "model": "vmaf_4k_v0.6.1"
        }
      },
      {
        "name": "Tag VMAF Score",
        "sourceRepo": "Local",
        "pluginName": "tagVmafScore",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "rsTag",
        "position": {
          "x": 48,
          "y": 504
        }
      },
      {
        "name": "Mark encoded file",
        "sourceRepo": "Community",
        "pluginName": "setFlowVariable",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "dDKUaOtQJ",
        "position": {
          "x": 0,
          "y": -96
        },
        "inputsDB": {
          "variable": "encodedFile",
          "value": "{{{args.inputFileObj._id}}}"
        }
      },
      {
        "name": "Set working file to source",
        "sourceRepo": "Community",
        "pluginName": "setWorkingFile",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "yFy8L62Ra",
        "position": {
          "x": 0,
          "y": -24
        },
        "inputsDB": {
          "source": "customPath",
          "customPath": "{{{args.variables.user.sourceFile}}}"
        }
      },
      {
        "name": "Check av1",
        "sourceRepo": "Community",
        "pluginName": "checkStreamProperty",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "bXcJOIKDV",
        "position": {
          "x": 0,
          "y": 12
        },
        "inputsDB": {
          "streamType": "video",
          "valuesToMatch": "av1"
        }
      },
      {
        "name": "Check CPU decode codecs",
        "sourceRepo": "Community",
        "pluginName": "checkStreamProperty",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "67-hpK2B2",
        "position": {
          "x": 192,
          "y": 12
        },
        "inputsDB": {
          "streamType": "video",
          "valuesToMatch": "msmpeg4v3,msmpeg4v2,msmpeg4v1,h263"
        }
      },
      {
        "name": "Route to VMAF CPU decode node",
        "sourceRepo": "Community",
        "pluginName": "tagsWorkerType",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "Zj8Xh5Ks4",
        "position": {
          "x": 144,
          "y": 96
        },
        "inputsDB": {
          "requiredWorkerType": "GPU",
          "requiredNodeTags": "vmaf,cpudecode"
        }
      },
      {
        "name": "Route to VMAF any node",
        "sourceRepo": "Community",
        "pluginName": "tagsWorkerType",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "J6gjNKEKS",
        "position": {
          "x": 312,
          "y": 108
        },
        "inputsDB": {
          "requiredWorkerType": "GPU",
          "requiredNodeTags": "vmaf"
        }
      },
      {
        "name": "Set working file to encode",
        "sourceRepo": "Community",
        "pluginName": "setWorkingFile",
        "version": "1.0.0",
        "fpEnabled": true,
        "id": "Bo_f-38uT",
        "position": {
          "x": 0,
          "y": 180
        },
        "inputsDB": {
          "source": "customPath",
          "customPath": "{{{args.variables.user.encodedFile}}}"
        }
      }
    ],
    "flowEdges": [
      {
        "source": "rsInput",
        "sourceHandle": "1",
        "target": "dDKUaOtQJ",
        "targetHandle": null,
        "id": "HJ2r-T50-"
      },
      {
        "source": "dDKUaOtQJ",
        "sourceHandle": "1",
        "target": "rsReadSrc",
        "targetHandle": null,
        "id": "kB383tqES"
      },
      {
        "source": "rsReadSrc",
        "sourceHandle": "1",
        "target": "yFy8L62Ra",
        "targetHandle": null,
        "id": "Zaogoxfh7"
      },
      {
        "source": "yFy8L62Ra",
        "sourceHandle": "1",
        "target": "bXcJOIKDV",
        "targetHandle": null,
        "id": "JtsVWe7NP"
      },
      {
        "source": "bXcJOIKDV",
        "sourceHandle": "1",
        "target": "rsRoute",
        "targetHandle": null,
        "id": "3ZyFx8Tp3"
      },
      {
        "source": "bXcJOIKDV",
        "sourceHandle": "2",
        "target": "67-hpK2B2",
        "targetHandle": null,
        "id": "thPsWIkJL"
      },
      {
        "source": "67-hpK2B2",
        "sourceHandle": "1",
        "target": "Zj8Xh5Ks4",
        "targetHandle": null,
        "id": "gvxu62h-O"
      },
      {
        "source": "67-hpK2B2",
        "sourceHandle": "2",
        "target": "J6gjNKEKS",
        "targetHandle": null,
        "id": "S_Hmz1Z4M"
      },
      {
        "source": "rsRoute",
        "sourceHandle": "1",
        "target": "Bo_f-38uT",
        "targetHandle": null,
        "id": "hdaW16_BL"
      },
      {
        "source": "Zj8Xh5Ks4",
        "sourceHandle": "1",
        "target": "Bo_f-38uT",
        "targetHandle": null,
        "id": "AWvGVWHnf"
      },
      {
        "source": "J6gjNKEKS",
        "sourceHandle": "1",
        "target": "Bo_f-38uT",
        "targetHandle": null,
        "id": "5bD59dTv4"
      },
      {
        "source": "Bo_f-38uT",
        "sourceHandle": "1",
        "target": "rsRes",
        "targetHandle": null,
        "id": "LCICFyyGz"
      },
      {
        "source": "rsRes",
        "sourceHandle": "1",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes1"
      },
      {
        "source": "rsRes",
        "sourceHandle": "2",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes2"
      },
      {
        "source": "rsRes",
        "sourceHandle": "3",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes3"
      },
      {
        "source": "rsRes",
        "sourceHandle": "4",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes4"
      },
      {
        "source": "rsRes",
        "sourceHandle": "5",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes5"
      },
      {
        "source": "rsRes",
        "sourceHandle": "8",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes8"
      },
      {
        "source": "rsRes",
        "sourceHandle": "9",
        "target": "rsBit",
        "targetHandle": null,
        "id": "rsRes9"
      },
      {
        "source": "rsRes",
        "sourceHandle": "6",
        "target": "rsBit4k",
        "targetHandle": null,
        "id": "rsRes6"
      },
      {
        "source": "rsRes",
        "sourceHandle": "7",
        "target": "rsBit4k",
        "targetHandle": null,
        "id": "rsRes7"
      },
      {
        "source": "rsBit",
        "sourceHandle": "1",
        "target": "rsVmaf10",
        "targetHandle": null,
        "id": "rsBit1"
      },
      {
        "source": "rsBit",
        "sourceHandle": "2",
        "target": "rsVmaf8",
        "targetHandle": null,
        "id": "rsBit2"
      },
      {
        "source": "rsBit4k",
        "sourceHandle": "1",
        "target": "rsVmaf4k10",
        "targetHandle": null,
        "id": "rsBit4k1"
      },
      {
        "source": "rsBit4k",
        "sourceHandle": "2",
        "target": "rsVmaf4k8",
        "targetHandle": null,
        "id": "rsBit4k2"
      },
      {
        "source": "rsVmaf8",
        "sourceHandle": "1",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf8Pass"
      },
      {
        "source": "rsVmaf8",
        "sourceHandle": "2",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf8Fail"
      },
      {
        "source": "rsVmaf10",
        "sourceHandle": "1",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf10Pass"
      },
      {
        "source": "rsVmaf10",
        "sourceHandle": "2",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf10Fail"
      },
      {
        "source": "rsVmaf4k8",
        "sourceHandle": "1",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf4k8Pass"
      },
      {
        "source": "rsVmaf4k8",
        "sourceHandle": "2",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf4k8Fail"
      },
      {
        "source": "rsVmaf4k10",
        "sourceHandle": "1",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf4k10Pass"
      },
      {
        "source": "rsVmaf4k10",
        "sourceHandle": "2",
        "target": "rsTag",
        "targetHandle": null,
        "id": "rsVmaf4k10Fail"
      }
    ]
  });
exports.details = details;
