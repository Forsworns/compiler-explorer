// Copyright (c) 2025, Compiler Explorer Authors
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
//
//     * Redistributions of source code must retain the above copyright notice,
//       this list of conditions and the following disclaimer.
//     * Redistributions in binary form must reproduce the above copyright
//       notice, this list of conditions and the following disclaimer in the
//       documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {CompilationInfo, CompilationResult} from '../../types/compilation/compilation.interfaces.js';
import {ExecutionOptionsWithEnv} from '../../types/compilation/compilation.interfaces.js';
import type {PreliminaryCompilerInfo} from '../../types/compiler.interfaces.js';
import type {ParseFiltersAndOutputOptions} from '../../types/features/filters.interfaces.js';
import {CompilationEnvironment} from '../compilation-env.js';
import {PTXAsmParser} from '../parsers/asm-parser-ptx.js';
import {RustCompiler} from './rust.js';

const KERNEL_PTX = 'kernels.ptx';

export class RustcCgNvvmCompiler extends RustCompiler {
    ptxParser: PTXAsmParser;

    static override get key() {
        return 'rustc-cg-nvvm';
    }

    constructor(info: PreliminaryCompilerInfo, env: CompilationEnvironment) {
        super(info, env);
        this.compiler.supportsIrView = false;
        this.compiler.supportsDeviceAsmView = true;
        this.ptxParser = new PTXAsmParser(this.compilerProps);
    }

    override async runCompiler(
        compiler: string,
        options: string[],
        inputFilename: string,
        execOptions: ExecutionOptionsWithEnv,
        filters?: ParseFiltersAndOutputOptions,
    ): Promise<CompilationResult> {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ce-rustc-cg-nvvm-'));

        try {
            const kernelDir = await this.createTemporaryCargoProject(tempDir, inputFilename);

            const cargoOptions = ['build'];
            const cargoExecOptions = {customCwd: kernelDir, ...execOptions};
            const result = await super.runCompiler(compiler, cargoOptions, inputFilename, cargoExecOptions);
            console.log('compile result', result);

            // find the compiled ptx
            const ptxFile = path.join(tempDir, KERNEL_PTX);
            try {
                await fs.access(ptxFile);
                const ptxContent = await fs.readFile(ptxFile, 'utf8');
                return {
                    ...result,
                    asm: ptxContent,
                };
            } catch (e) {
                console.error('PTX file not found or inaccessible:', ptxFile, e);
            }
            return result;
        } finally {
            await fs.rm(tempDir, {recursive: true, force: true});
        }
    }

    private async createTemporaryCargoProject(tempDir: string, inputFilename: string): Promise<string> {
        // ./
        //  └── kernels
        //      ├── build.rs
        //      ├── Cargo.toml
        //      └── src
        //          └── lib.rs
        const kernelDir = path.join(tempDir, 'kernels');
        const kernelSrcDir = path.join(tempDir, 'kernels', 'src');
        await fs.mkdir(kernelSrcDir, {recursive: true});

        // write the user input to the kernel file
        const inputFileContent = await fs.readFile(inputFilename, 'utf8');
        await fs.writeFile(path.join(kernelSrcDir, 'lib.rs'), inputFileContent);

        // kernels Cargo.toml
        const kernelsCargoToml = `[package]
name = "kernels"
version = "0.1.0"
edition = "2024"

[dependencies]
cuda_std = { version = ">=0.2"}

[build-dependencies]
cuda_builder = { version = ">=0.3"}

[lib]
crate-type = ["cdylib", "rlib"]
`;
        await fs.writeFile(path.join(kernelDir, 'Cargo.toml'), kernelsCargoToml);

        // project build.rs
        const buildRs = `use std::env;
use std::path;

use cuda_builder::CudaBuilder;

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=kernels");

    let out_path = ${tempDir};
    let manifest_dir = path::PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());

    CudaBuilder::new(manifest_dir))
        .copy_to(out_path.join(${KERNEL_PTX}))
        .build()
        .unwrap();
}
`;
        await fs.writeFile(path.join(kernelDir, 'build.rs'), buildRs);

        return kernelSrcDir;
    }

    override async extractDeviceCode(
        result: CompilationResult,
        filters: ParseFiltersAndOutputOptions,
        compilationInfo: CompilationInfo,
    ) {
        const {demangle} = filters;
        const devices = {...result.devices};

        if (result.asm && typeof result.asm === 'string') {
            const parser = this.ptxParser;
            const processedAsm = await this.postProcessAsm(
                {
                    okToCache: demangle,
                    ...parser.process(result.asm, {...filters, binary: false}),
                },
                {...filters, binary: false},
            );

            devices['PTX (nvvm)'] = processedAsm;
        } else {
            console.error('PTX file not found in the CompilationResult:', result);
        }

        result.devices = devices;
        return result;
    }
}
