import "./style.css";

document.querySelector("button").addEventListener("click", () => {
  import("./detail.js").then(({ detail }) => {
    document.querySelector("output").textContent = detail;
  }, reportError);
});
