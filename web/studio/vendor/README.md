本目录包含 Leaflet 1.9.4 的分发版 JS 和 CSS，以及用于压缩、解压、生成 FWSS 瓦片文件名的 codec.js。许可证见同目录的 LICENSE 文件。
仅使用自定义节点图标，不使用 Leaflet 默认图标。

在空的临时目录中可重建依赖，生成后将文件及对应许可证放入本目录。

```sh
npm install leaflet@1.9.4 fflate@0.8.2 js-md5@0.8.3 esbuild@0.28.2
echo "export {zipSync,unzipSync,zlibSync,unzlibSync,strToU8,strFromU8} from 'fflate'; export {default as md5} from 'js-md5';" > codec-source.js
./node_modules/.bin/esbuild codec-source.js --bundle --define:process=undefined --format=esm --minify --outfile=codec.js
cp node_modules/leaflet/dist/leaflet.js node_modules/leaflet/dist/leaflet.css .
```
